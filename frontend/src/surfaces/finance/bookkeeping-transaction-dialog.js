// The bookkeeping transaction as a record in its dialog (dakit record
// detail): the dialog head carries the counterparty, the record starts at its
// context line. One state (is the invoice attached), the amount once, the one
// next step, then the invoice files, what the payment was for and the facts.
// The matched statement line and further suggestions are closed rows. Pure
// markup: the modal (bookkeeping-transaction-modal.js) owns loading and events.
import { recordLayout } from "../../core/record.js";
import { sponsorRecordPath } from "../../core/sponsor-routes.js";
import { cashDate, ledgerDate, monthLabel } from "./bookkeeping-format.js";
import { eurValue, originalValue, readableTransactionDescription } from "./bookkeeping-ledger.js";
import { bookkeepingVendorPresentation } from "./bookkeeping-vendors.js";
import { reviewFact } from "./bookkeeping-review.js";

const text = (value) => String(value ?? "").trim();
const filled = (value) => text(value) !== "";
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const capitalize = (value) => (value ? value.charAt(0).toUpperCase() + value.slice(1) : "");

const CLOSE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"'
  + ' stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';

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

function invoiceDocuments({ invoice, invoices, documents }) {
  if (Array.isArray(invoices)) return invoices;
  if (invoice) return Array.isArray(invoice) ? invoice : [invoice];
  if (Array.isArray(documents)) {
    return documents.filter((document) =>
      document?.status === "active" &&
      ["invoice", "receipt", "credit-note", "credit_note", "other-evidence", "proof"]
        .includes(String(document?.documentType || "").toLowerCase()),
    );
  }
  return [];
}

const DOCUMENT_KINDS = { receipt: "Receipt", "credit-note": "Credit note", credit_note: "Credit note", "other-evidence": "Other evidence", proof: "Proof" };

// A file is shown by its name and opens from it; an invoice needs no kind.
function invoiceRowMarkup(document, index, e) {
  const id = text(document?.id || document?.documentId);
  const filename = text(document?.filename || document?.originalFilename || document?.fileName || document?.name)
    || `Attached invoice ${index + 1}`;
  const kind = DOCUMENT_KINDS[String(document?.documentType || "").toLowerCase()] || "";
  const name = id
    ? `<button type="button" class="bk-text-link bk-tx-row__name" data-view-document="${e(id)}" aria-label="${e(`Open invoice · ${filename}`)}">${e(filename)}</button>`
    : `<span class="bk-tx-row__name">${e(filename)}</span>`;
  return `<li class="bk-tx-row">${name}${kind ? `<span class="bk-tx-row__meta">${e(kind)}</span>` : ""}</li>`;
}

/** How many suggestions a loaded result holds; null while it is loading or failed. */
export function suggestionCounts(suggestions) {
  if (!suggestions || suggestions.failed) return null;
  return { documents: (suggestions.documents || []).length, deals: (suggestions.sponsor?.deals || []).length };
}

/**
 * Files and sponsor deals that may belong to the transaction. With `lead`
 * the first one carries the record's filled button; the rest stay secondary.
 */
export function suggestionsMarkup({ suggestions, humanize, formatAmount, e, lead = false }) {
  if (suggestions?.failed) return `<p class="bk-tx-note">Suggestions are unavailable right now.</p>`;
  if (!suggestions) return `<p class="bk-tx-note" role="status">Looking for matches…</p>`;
  const documents = suggestions.documents || [];
  const deals = suggestions.sponsor?.deals || [];
  if (!documents.length && !deals.length)
    return `<p class="bk-tx-note">No matching invoice or sponsor deal found.</p>`;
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
        <span class="bk-tx-row__meta">${why(deal.reasons)}. Link the payment in the deal.</span>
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
const retryButton = `<button type="button" class="dk-button dk-button--secondary" data-retry-statement-link>Retry</button>`;

// Where the statement match stands, in the words both the next step and the
// Statement section use.
function statementState({ statementLink, statementCandidates, statementPending, statementError }) {
  if (statementLink) return "matched";
  if (statementError) return "failed";
  if (statementPending) return "pending";
  return statementCandidates.length ? "candidates" : "none";
}

const NOT_MATCHED = "Not matched to a statement";
const NOTHING_TO_MATCH = "Nothing to match yet";

const MARK_REVIEWED = { label: "Mark reviewed", attributes: "data-mark-reviewed" };
const awaitsReview = (view) => !view.voided && view.review?.kind === "transaction" && view.review.review === "pending";
// With nothing else left, marking the row reviewed is the next step and the
// band carries its control; while another step is open it waits in the head.
const bandOffersReview = (view) => awaitsReview(view) && !view.needsInvoice && view.statement === "matched";

// The next step, said once. The invoice comes first; with it attached the
// step is the statement match, and its control lives in the band.
function nextMarkup(view, renderers) {
  const { needsInvoice, statement, counts } = view;
  if (view.voided) return "";
  if (needsInvoice) {
    const dealOnly = counts && !counts.documents && counts.deals > 0;
    const found = counts ? counts.documents + counts.deals : 0;
    return recordLayout.nextMarkup({
      text: dealOnly ? "Match it to a sponsor deal" : "Attach the invoice",
      meta: !counts ? "" : dealOnly ? `${plural(counts.deals, "possible deal")} below`
        : found ? `${plural(found, "suggested match", "suggested matches")} below`
        : "No matching file found. Upload the PDF in Files & statements; it is suggested here once it is read.",
    });
  }
  if (statement === "candidates") {
    return recordLayout.nextMarkup({
      text: "Match it to a statement line",
      detailHtml: candidateSelectMarkup(view.statementCandidates, renderers),
      actionHtml: linkLineButton("primary"),
    });
  }
  if (statement === "pending") return recordLayout.nextMarkup({ idle: true, text: "Checking the bank statement…" });
  if (statement === "failed") {
    return recordLayout.nextMarkup({
      idle: true, text: "Could not check the bank statement", meta: view.statementError, actionHtml: retryButton,
    });
  }
  if (statement === "none") return recordLayout.nextMarkup({ idle: true, text: NOTHING_TO_MATCH });
  if (bandOffersReview(view)) {
    return recordLayout.nextMarkup({ text: "Mark it reviewed", action: { ...MARK_REVIEWED, variant: "primary" } });
  }
  return recordLayout.nextMarkup({ idle: true, text: "Nothing left to do" });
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
  const documentId = text(link.statementDocumentId || link.documentId);
  const artifactId = text(link.statementArtifactId || link.artifactId);
  const target = documentId ? ` data-view-document="${e(documentId)}"` : artifactId ? ` data-view-artifact="${e(artifactId)}"` : " disabled";
  return `<div><button type="button" class="dk-button dk-button--secondary dk-button--sm"${target}>Open statement</button></div>`;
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

// While the invoice is the next step, the statement match keeps its control
// in a section of its own.
function statementSectionMarkup(view, renderers) {
  const { e } = renderers;
  const body = {
    pending: `<p class="bk-tx-note" role="status">Checking the linked statement line…</p>`,
    failed: `<p class="bk-tx-note" role="status">Could not load statement details: ${e(view.statementError)}</p><div>${retryButton}</div>`,
    none: `<p class="bk-tx-note">${NOT_MATCHED}</p>`,
    candidates: `<div class="bk-tx-match">${candidateSelectMarkup(view.statementCandidates, renderers)}${linkLineButton("secondary")}</div>`,
  }[view.statement];
  return recordLayout.sectionMarkup({ title: "Statement", level: "h3", attributes: "data-tx-statement", bodyHtml: body });
}

function whatMarkup(description, editable, e) {
  if (!editable) return "";
  return `<form class="bk-tx-what" data-what-form>
      <label class="dk-label" for="bk-tx-what-input">What for</label>
      <div class="bk-tx-what__row">
        <input class="dk-input" id="bk-tx-what-input" name="description" value="${e(description)}" maxlength="300" placeholder="Describe what this payment is for" />
        <button type="submit" class="dk-button dk-button--secondary">Save</button>
      </div>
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
    title: "Split", level: "h3", meta: plural(allocations.length, "invoice row"), attributes: "data-tx-allocations",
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
  return [
    ["What for", view.editableWhat ? "" : view.description],
    // The state line shows the day the money moved, as the month table does.
    ["Transaction date", booked && view.date && booked !== view.date ? ledgerDate(booked) : ""],
    // The state line shows the EUR value; a payment in another currency adds what was charged.
    ["Original amount", original !== null && view.eur !== null ? { text: signed(original, currency), data: true } : ""],
    ["Exchange rate", rate ? [`1 EUR = ${rate} ${currency}`, transaction.exchangeRateDate ? ledgerDate(transaction.exchangeRateDate) : "",
      transaction.exchangeRateSource].filter(filled).join(" · ") : ""],
    ["VAT", [vat, reverseCharge ? "Reverse charge" : ""].filter(Boolean).join(" · ")],
    ["Category", text(transaction.category) || "Uncategorized"],
    ["Type", transaction.subtype],
    ["Review", view.voided ? "" : reviewFact(view.review)],
    ["Name at the bank", rawName && rawName !== view.title ? rawName : ""],
  ].map(([term, value]) => [term, typeof value === "string" ? text(value) : value]).filter(([, value]) => value !== "" && value != null)
    .map(([term, value]) => [term, typeof value === "string" ? { html: e(value) } : value]);
}

/**
 * The transaction record: head (context, one state, amount, date, account),
 * the next step, then invoices, what it was for, the split, the facts and
 * closed rows. The caller supplies the attached files, the statement context
 * and the loaded suggestions; `isOpen(key)` restores an opened row.
 */
export function bookkeepingTransactionSummaryMarkup({
  transaction = {},
  invoice,
  invoices,
  documents,
  statementLink = null,
  statementCandidates = [],
  statementPending = false,
  statementError = "",
  suggestions = null,
  accountName = "",
  // The row's entry in the month's review state: pending, reviewed or exempt.
  review = null,
  editableWhat = false,
  humanize,
  isOpen = () => false,
  escape,
  formatAmount,
} = {}) {
  const renderers = requiredRenderers(escape, formatAmount);
  const { e, signed } = renderers;
  const invoiceList = invoiceDocuments({ invoice, invoices, documents });
  const candidates = Array.isArray(statementCandidates) ? statementCandidates : [];
  const voided = transaction.voidStatus === "voided";
  const eur = eurValue(transaction);
  const original = originalValue(transaction);
  const currency = text(transaction.currency || "EUR").toUpperCase();
  const income = String(transaction.entryType || "").toLowerCase().includes("income");
  const view = {
    title: text(transaction.counterparty) || "Unknown",
    description: readableTransactionDescription(transaction),
    voided,
    eur,
    needsInvoice: !voided && invoiceList.length === 0,
    invoiceCount: invoiceList.length,
    statementLink,
    statementCandidates: candidates,
    statementError,
    statement: statementState({ statementLink, statementCandidates: candidates, statementPending, statementError }),
    counts: suggestionCounts(suggestions),
    account: text(accountName),
    review,
    date: cashDate(transaction),
    editableWhat,
    isOpen,
  };
  const status = voided ? { label: "Voided" }
    : invoiceList.length ? { label: "Invoice attached", tone: "success" }
    : { label: "No invoice", tone: "warning" };
  const amountFact = eur !== null ? signed(eur, "EUR") : original !== null ? signed(original, currency) : "";
  const deal = filled(transaction.sponsorDealId)
    ? ` · <a href="${e(sponsorRecordPath("deal", transaction.sponsorDealId))}">Sponsor deal</a>` : "";
  const headHtml = recordLayout.headMarkup({
    contextHtml: `${income ? "Income" : "Expense"}${deal}`,
    status: { ...status, attributes: `data-tx-state="${voided ? "voided" : invoiceList.length ? "attached" : "missing"}"` },
    facts: [
      amountFact ? { text: amountFact, data: true, attributes: "data-tx-amount" } : null,
      view.date ? ledgerDate(view.date) : null,
      view.account || null,
    ].filter(Boolean),
    secondary: awaitsReview(view) && !bandOffersReview(view) ? [MARK_REVIEWED] : [],
    more: !voided && review?.kind === "transaction" && review.review === "reviewed"
      ? [{ label: "Set back to pending review", attributes: "data-unmark-reviewed" }] : [],
  });

  const suggestionList = suggestionsMarkup({ suggestions, humanize, formatAmount: renderers.amount, e, lead: view.needsInvoice });
  const invoicesHtml = invoiceList.length
    ? recordLayout.sectionMarkup({
        title: invoiceList.length === 1 ? "Invoice" : "Invoices", level: "h3", attributes: "data-tx-invoices",
        bodyHtml: `<ul class="bk-tx-rows">${invoiceList.map((document, index) => invoiceRowMarkup(document, index, e)).join("")}</ul>`,
      })
    : voided ? "" : recordLayout.sectionMarkup({
        title: "Suggested matches", level: "h3", attributes: "data-tx-suggestions", bodyHtml: suggestionList,
      });
  const facts = recordLayout.factsMarkup(detailFacts(transaction, view, renderers));
  const found = view.counts ? view.counts.documents + view.counts.deals : 0;
  const disclosures = [
    statementLink ? matchedStatementMarkup(view, renderers) : "",
    // With an invoice attached, further matches are secondary: a closed row, and no row when there are none.
    invoiceList.length && found ? recordLayout.disclosureMarkup({
      title: "Other suggestions",
      meta: [view.counts.documents ? plural(view.counts.documents, "file") : "", view.counts.deals ? plural(view.counts.deals, "sponsor deal") : ""]
        .filter(Boolean).join(", "),
      open: isOpen("suggestions"),
      attributes: 'data-tx-disclosure="suggestions"',
      bodyHtml: suggestionList,
    }) : "",
  ].filter(Boolean).join("");
  const mainHtml = [
    invoicesHtml,
    whatMarkup(view.description, editableWhat, e),
    allocationsMarkup(transaction, renderers),
    view.needsInvoice && !statementLink ? statementSectionMarkup(view, renderers) : "",
    facts ? recordLayout.sectionMarkup({ title: "Details", level: "h3", bodyHtml: facts }) : "",
    disclosures ? `<div class="dk-disclosures">${disclosures}</div>` : "",
  ].filter(Boolean).join("");
  return recordLayout.markup({
    className: "bk-tx-record",
    attributes: `data-tx-record="${e(transaction.id || "")}"`,
    headHtml,
    nextHtml: nextMarkup(view, renderers),
    mainHtml,
  });
}

/** The record's place when the address names a transaction the ledger does not have. */
export function bookkeepingTransactionMissingMarkup() {
  return `<div class="dk-empty dk-empty--compact" data-tx-missing>
      <p class="dk-empty__title">This transaction is not in the ledger</p>
      <p class="dk-empty__desc">It may have been removed, or the link is incomplete.</p>
      <div class="dk-empty__actions">
        <button type="button" class="dk-button dk-button--secondary" data-close-transaction-dialog>Back to the transactions</button>
      </div>
    </div>`;
}

/** The dialog's own head (the record's name and Close) around the record. */
export function bookkeepingTransactionDialogMarkup({ title = "Transaction", content = "", titleId = "bookkeeping-transaction-dialog-title", escape } = {}) {
  if (typeof escape !== "function") throw new TypeError("escape must be a function");
  const e = (value) => escape(String(value ?? ""));
  return `<div class="dk-dialog__head">
      <h2 id="${e(titleId)}">${e(title)}</h2>
      <button type="button" class="dk-icon-button" data-close-transaction-dialog aria-label="Close transaction details">${CLOSE_ICON}</button>
    </div>
    <div class="dk-dialog__body">${content}</div>`;
}
