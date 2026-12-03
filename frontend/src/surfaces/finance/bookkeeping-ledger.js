// The transaction table: one dense row per transaction, the same columns
// as the bookkeeping spreadsheet it replaces (date, counterparty, what,
// original amount, EUR amount, account, type, category). Pure
// functions from records to markup and from URL state to filters; the
// surface (bookkeeping.js) owns fetching, events and saving.
import { sponsorRecordPath } from "../../core/sponsor-routes.js";
import { html } from "./shared.js";
import { cashDate, entryDirection, formatAmount, ledgerDate, monthLabel, monthOf } from "./bookkeeping-format.js";
import { bookkeepingVendorPresentation } from "./bookkeeping-vendors.js";
import { accountLabel } from "./bookkeeping-statement.js";

// Query parameters the bookkeeping route keeps in the URL.
export const LEDGER_PARAMS = ["month", "q", "account", "dir", "category", "tx", "view", "invoice"];
export const SECONDARY_VIEWS = ["files", "package", "invoices", "tuition"];

// The classification columns: "Type" is stored as `subtype`, "Category" as
// `category`. The spreadsheet's Period column is not shown in the table: it
// was copied in with the sheet layout (efdd13e5), nobody asked for it.
export const CLASSIFICATION_FIELDS = [
  { field: "subtype", label: "Type" },
  { field: "category", label: "Category" },
];

// The account a transaction went through. The sheet's Statement column holds
// either the account name or "Account - statement-file.pdf".
export function accountOf(entry) {
  const ref = String(entry?.statementRef || "").trim();
  if (!ref) return "";
  return ref.split(" - ")[0].trim();
}

// Short readable labels for statement refs on rows with no linked bank
// statement. Rows linked to an uploaded statement use its account name.
const SHORT_ACCOUNT_LABELS = Object.freeze([
  [/^revolut/i, "Revolut"],
  [/^finom/i, "Finom"],
  [/^n26\b/i, "N26"],
  [/^n96\b/i, "N26-personal"],
  [/^paypal/i, "PayPal"],
  [/^wise/i, "Wise"],
]);

export function shortAccountLabel(ref) {
  const text = String(ref || "").trim();
  if (!text) return "";
  if (/^[a-z]+:[a-z]+:/i.test(text) || text.length > 24) return "";
  for (const [pattern, label] of SHORT_ACCOUNT_LABELS) {
    if (pattern.test(text)) return label;
  }
  return text.split(/\s+/)[0];
}

// Display name for the account column: the uploaded statement's account
// name when the transaction is paired with a bank line, else the short
// label for its statement reference.
export function resolveAccountName(entry, statementLinks = new Map()) {
  if (entry?.missingReceipt) return entry.statementRef;
  const link = statementLinks instanceof Map ? statementLinks.get(String(entry?.id || "")) : null;
  if (link?.accountName) return link.accountName;
  return shortAccountLabel(accountOf(entry));
}

// A supplier credit note is a positive contra-expense, never revenue and
// never a debit match. Posted rows are stored as expense with subtype
// Refund or a credit-note:<number> source key (see backend
// finance/summary isRefundRow); pending drafts carry subtype Refund or a
// credit_note docType in their extraction/facts metadata. Descriptions
// alone never mark a refund.
export function isSupplierCreditEntry(entry) {
  if (String(entry?.subtype || "").trim() === "Refund") return true;
  if (String(entry?.sourceKey || "").startsWith("credit-note:")) return true;
  return false;
}

const normalizeDocType = (value) => String(value || "").trim().toLowerCase().replace(/-/g, "_");

/** Pending draft credit detection: subtype Refund, or a credit_note docType that is not customer income. */
export function isSupplierCreditInvoice(invoice) {
  const fields = invoice?.fields || {};
  if (String(fields.subtype || "").trim() === "Refund") return true;
  const candidates = [
    invoice?.extraction?.documentType,
    invoice?.extraction?.docType,
    invoice?.docType,
    invoice?.documentType,
    invoice?.facts?.docType,
    invoice?.facts?.documentType,
  ];
  const direction = String(
    invoice?.extraction?.direction || invoice?.facts?.direction || invoice?.direction || "expense",
  ).toLowerCase();
  if (direction === "income") return false;
  return candidates.some((candidate) => normalizeDocType(candidate) === "credit_note");
}

const sign = (entry) => (entryDirection(entry) === "income" || isSupplierCreditEntry(entry) ? 1 : -1);

function signedValue(entry, raw) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? sign(entry) * value : null;
}

// Signed EUR value: the amount itself for EUR records, the recorded
// conversion otherwise; null when a foreign amount has no EUR value yet.
export function eurValue(entry) {
  const currency = String(entry?.currency || "EUR").toUpperCase();
  return signedValue(entry, currency === "EUR" ? entry?.amount : entry?.amountEur);
}

// Signed original-currency value, only for non-EUR records.
export function originalValue(entry) {
  const currency = String(entry?.currency || "EUR").toUpperCase();
  return currency === "EUR" ? null : signedValue(entry, entry?.amount);
}

// Signed net EUR value: the gross amount minus VAT, in the transaction's
// direction. VAT-free rows keep their gross value.
export function netValue(entry, financeEntry) {
  const gross = eurValue(entry);
  if (gross === null) return null;
  const vat = Number(financeEntry?.vatEur);
  if (!Number.isFinite(vat) || vat === 0) return gross;
  return Math.round((gross - Math.sign(gross || 1) * Math.abs(vat)) * 100) / 100;
}

const filled = (value) => String(value ?? "").trim() !== "";
const countsInLedgerTotals = (entry) => !entry.pendingInvoiceDraft && !entry.missingReceipt;
const cents = (value) => Math.sign(value) * Math.round(Math.abs(value) * 100 + 1e-8);

// A row still needs classifying while the sheet's Type or Category is blank.
export function needsCategory(entry) {
  return !filled(entry.subtype) || !filled(entry.category);
}

// The value list a classification dropdown offers: every distinct value in
// use, the most common spelling winning among case/space variants.
export function vocabulary(entries, field) {
  const byKey = new Map();
  for (const entry of entries) {
    const value = String(entry?.[field] ?? "").trim();
    if (!value) continue;
    const key = value.toLowerCase();
    const spellings = byKey.get(key) || new Map();
    spellings.set(value, (spellings.get(value) || 0) + 1);
    byKey.set(key, spellings);
  }
  return [...byKey.values()]
    .map((spellings) => [...spellings.entries()].sort((a, b) => b[1] - a[1])[0][0])
    .sort((a, b) => a.localeCompare(b));
}

export function accountsOf(entries, statementLinks = new Map()) {
  return [...new Set(entries.map((entry) => resolveAccountName(entry, statementLinks)).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

const INVOICE_EVIDENCE_TYPES = new Set([
  "invoice", "receipt", "credit-note", "credit_note", "other-evidence", "proof",
]);

/** Active invoice, receipt, credit note, and proof PDFs linked as evidence. */
export function linkedEvidenceDocuments(entry, links, documents) {
  if (!entry?.id) return [];
  const ids = new Set((Array.isArray(links) ? links : [])
    .filter((link) => link.transactionId === entry.id && link.coverageType === "evidence")
    .map((link) => String(link.documentId || "")));
  const linked = (Array.isArray(documents) ? documents : []).filter((document) =>
    ids.has(String(document.id || ""))
      && document.status === "active"
      && INVOICE_EVIDENCE_TYPES.has(String(document.documentType || "")),
  );
  return linked.length ? linked : invoiceSourceDocuments(entry);
}

export const INVOICE_SOURCE_PREFIX = "invoice:";

/**
 * Rows the invoice intake booked (sourceType "invoice") hold their PDF as the
 * confirmed invoice's source artifact, not as a bookkeeping document link, so
 * /links never lists it. The month package already resolves it that way; the
 * table does the same and opens it through /invoices/:id/document.
 */
export function invoiceSourceDocuments(entry) {
  const invoiceId = String(entry?.invoiceId || "").trim();
  if (!invoiceId || !String(entry?.documentArtifactId || "").trim()) return [];
  const number = String(entry.invoiceNumber || "").trim();
  return [{
    id: `${INVOICE_SOURCE_PREFIX}${invoiceId}`,
    status: "active",
    documentType: "invoice",
    originalFilename: number ? `Invoice ${number}` : `Invoice from ${entry.counterparty || "vendor"}`,
  }];
}

// URL state -> filters. Unknown values fall back to "show everything".
export function filtersFromParams(params) {
  const get = (name) => String(params?.get?.(name) || "").trim();
  const dir = get("dir");
  return {
    q: get("q"),
    account: get("account"),
    dir: ["expense", "income"].includes(dir) ? dir : "",
    category: get("category"),
  };
}

// Is the month lens ("YYYY-MM", "YYYY" or "all") showing this entry?
export function inLens(entry, lens) {
  if (lens === "all") return true;
  const month = monthOf(entry);
  return /^\d{4}$/.test(lens) ? month.startsWith(lens) : month === lens;
}

// The bookkeeping route as plain state: lens, filters, the open line item
// (a transaction id, or an invoice draft id while the invoice review is
// open) and the secondary view. The list context (month + filters) always
// travels with the item so Back returns to the same transaction list.
export function readBookkeepingRoute(search) {
  const params = new URLSearchParams(search || "");
  const get = (name) => String(params.get(name) || "").trim();
  const month = get("month");
  const view = get("view");
  return {
    lens: /^\d{4}(-\d{2})?$/.test(month) || month === "all" ? month : "",
    filters: filtersFromParams(params),
    tx: get("tx"),
    view: SECONDARY_VIEWS.includes(view) ? view : "",
    invoice: get("invoice"),
  };
}

// Plain state -> query string. The default month stays out of the URL; the
// invoice id only travels while the invoice review is open.
export function writeBookkeepingRoute({ lens, defaultLens, filters, tx, view, invoice }) {
  const params = new URLSearchParams();
  const values = {
    month: lens === defaultLens ? "" : lens,
    ...(filters || {}),
    tx: tx || "",
    view: view || "",
    invoice: view === "invoices" ? invoice || "" : "",
  };
  for (const name of LEDGER_PARAMS) if (values[name]) params.set(name, values[name]);
  const query = params.toString();
  return query ? `?${query}` : "";
}

// Highlight the open line item in the rendered table.
export function markSelectedLedgerRow(ledger, selectedId) {
  ledger.querySelectorAll("[data-tx]").forEach((row) => {
    if (row.dataset.tx === selectedId) row.setAttribute("aria-selected", "true");
    else row.removeAttribute("aria-selected");
  });
}

// History routing for the bookkeeping surface: the route mirrors the list
// context (month + filters) and the open item. User navigation (opening a
// line item, a draft, or a secondary view) pushes a history entry so browser
// Back returns to the same transaction list; filter keystrokes and
// re-renders replace in place. The surface owns its mutable state; the
// router reaches it through accessors so the surface module stays small.
// openDraft("") leaves the forwarded-invoice list on its own, closing a
// draft left open by an earlier visit.
// The address the shell routes to this surface; a history entry anywhere
// else (another workspace) is the shell's to restore.
const BOOKKEEPING_PATH = "/bookkeeping";
// History state of an entry the surface pushed to open an item or a view:
// the entry below it is where its own back buttons return, as Back does.
const OPENED_FROM = "bookkeepingOpenedFrom";
// The router of the bookkeeping surface on screen. The shell renders a new
// surface for every visit, so a new router retires the previous one instead
// of leaving it to react to every later Back and Forward.
let liveRouter = null;

export function createBookkeepingRouter({
  locationRef, historyRef, getRoute, setRoute, render, findEntry,
  openEntry, closeEntry, openDraft, isLive,
}) {
  // A surface reads and writes history only while it is the one on screen
  // at the bookkeeping address. The shell renders a new surface for each
  // route it rebuilds, and a request of the old one can still finish after
  // that; such a late callback must not rewrite the address, or the entry
  // of another workspace turns back into /bookkeeping.
  const ownsHistory = () => Boolean(locationRef)
    && String(locationRef.pathname || "").replace(/\/+$/, "") === BOOKKEEPING_PATH
    && (isLive ? Boolean(isLive()) : true);
  function sync({ push = false } = {}) {
    if (getRoute().view === "tuition" || !historyRef?.replaceState || !ownsHistory()) return;
    const { lens, defaultLens, filters, tx, view, invoice } = getRoute();
    const query = writeBookkeepingRoute({ lens, defaultLens, filters, tx, view, invoice });
    const next = `${BOOKKEEPING_PATH}${query}`;
    if (`${locationRef.pathname}${locationRef.search}` === next) return;
    if (push && historyRef.pushState)
      historyRef.pushState({ ...historyRef.state, [OPENED_FROM]: true }, "", next);
    else historyRef.replaceState(historyRef.state, "", next);
  }
  // The back button or Close of an item opened from the entry below returns
  // there, as browser Back does, so Back afterwards does not open it again.
  // A direct address has no such entry: false, and the caller navigates.
  function returnToPrevious() {
    if (!ownsHistory() || !historyRef?.back || !historyRef.state?.[OPENED_FROM]) return false;
    historyRef.back();
    return true;
  }
  // Browser Back/Forward restores the route (list context + open item)
  // without reloading the surface. Back to another workspace is the shell's.
  function restore() {
    if (!ownsHistory()) return;
    const route = readBookkeepingRoute(locationRef.search);
    // Tuition keeps its own history entries.
    if (route.view === "tuition") return;
    setRoute(route);
    render();
    const entry = route.tx ? findEntry(route.tx) : null;
    if (entry) openEntry(entry);
    else closeEntry();
    sync();
    if (route.view === "invoices") void openDraft(route.invoice);
  }
  const lifetime = new AbortController();
  if (typeof globalThis.addEventListener === "function")
    globalThis.addEventListener("popstate", restore, { signal: lifetime.signal });
  liveRouter?.retire();
  liveRouter = { sync, returnToPrevious, retire: () => lifetime.abort() };
  return liveRouter;
}

// What a click inside the ledger should do, without touching history or
// rendering: open a document, clear the filters, open a transaction line
// item, or open one pending invoice draft for review. Form controls and
// sponsor deal links keep their own behavior.
export function ledgerClickAction(target) {
  if (!target?.closest) return null;
  const documentId = target.closest("[data-view-document]")?.dataset.viewDocument;
  if (documentId) return { action: "document", id: documentId };
  const statementId = target.closest("[data-view-bank-statement]")?.dataset.viewBankStatement;
  if (statementId) return { action: "statement", id: statementId };
  if (target.closest("[data-clear-filters]")) return { action: "clear-filters" };
  // Both the counterparty link and the invoice-count icon open the line
  // item: anchors (allocation children) as well as buttons.
  const opener = target.closest("[data-open-tx]");
  if (opener?.dataset.openTx) return { action: "transaction", id: opener.dataset.openTx };
  if (target.closest("select, button, input, a[data-deal-link]")) return null;
  const draft = target.closest("[data-open-invoice-review]") || target.closest("[data-pending-invoice]");
  if (draft) {
    const id = draft.dataset.openInvoiceReview || draft.dataset.pendingInvoice;
    if (id) return { action: "invoice", id };
  }
  const row = target.closest("[data-tx]");
  if (row?.dataset.tx) return { action: "transaction", id: row.dataset.tx };
  return null;
}

const BANK_ONLY_EXCEPTION_LABELS = {
  owner_withdrawal: "Owner withdrawal",
  bank_fee: "Bank fee",
  tk_debit: "TK health insurance debit",
  tax_debit: "Tax debit",
  tax_refund: "Tax refund",
};

const MISSING_RECEIPT_LABEL = "Missing receipt or invoice";

/** Project unmatched statement lines for display in Bookkeeping. */
export function bankOnlyEntryFromMonthRow(row) {
  const bank = row?.bank;
  const kind = String(row?.exception?.kind || "");
  const label = Object.hasOwn(BANK_ONLY_EXCEPTION_LABELS, kind) ? BANK_ONLY_EXCEPTION_LABELS[kind] : "";
  const missingReceipt = row?.status === "no-invoice" && !row.exception;
  if (!bank?.key || row.ledger || row.documents?.length || (!label && !missingReceipt)) return null;
  const date = String(bank.date || row.date || "").slice(0, 10);
  const bankAmount = bank.amount ?? row.amount;
  const amount = Number(bankAmount);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !filled(bankAmount) || !Number.isFinite(amount)) return null;
  const currency = String(bank.currency || row.currency || "").toUpperCase();
  if (missingReceipt && !/^[A-Z]{3}$/.test(currency)) return null;
  const hasOriginal = missingReceipt && /^[A-Z]{3}$/.test(bank.origCurrency)
    && filled(bank.origAmount) && Number.isFinite(Number(bank.origAmount));
  return {
    transactionDate: date,
    amount: String(hasOriginal ? Math.abs(Number(bank.origAmount)) : Math.abs(amount)),
    currency: hasOriginal ? bank.origCurrency : currency || "EUR",
    entryType: amount < 0 ? "expense" : "income",
    counterparty: String(bank.counterparty || row.counterparty || label),
    description: String(row.description || bank.reference || label),
    statementRef: missingReceipt
      ? accountLabel(bank.accountId, currency, bank.wallet)
      : String(bank.wallet || bank.accountId || ""),
    period: date.slice(0, 7),
    reconciliationOnly: true,
    bankKey: String(bank.key),
    ...(missingReceipt ? {
      missingReceipt,
      statementId: bank.statementId,
      ...(hasOriginal && currency === "EUR" ? { amountEur: String(Math.abs(amount)) } : {}),
      ...(hasOriginal ? { statementAmount: Math.abs(amount), statementCurrency: currency } : {}),
    } : {
      id: `bank-only:${bank.key}`,
      subtype: label,
      category: label,
      reconciliationLabel: label,
      reconciliationState: row.exception.satisfied ? "confirmed" : "proof needed",
    }),
  };
}

export function bankOnlyEntriesFromMonthViews(views, entries) {
  const sourceKeys = new Set(entries.map((entry) => entry.sourceKey));
  const projections = new Map();
  for (const view of views) {
    for (const row of view?.rows || []) {
      const entry = bankOnlyEntryFromMonthRow(row);
      if (entry && !sourceKeys.has(`statement:${entry.bankKey}`)) {
        projections.set(entry.bankKey, entry);
      }
    }
  }
  return [...projections.values()];
}

export function filterEntries(entries, filters, { accountNameOf = resolveAccountName } = {}) {
  const query = filters.q.toLowerCase();
  return entries.filter((entry) => {
    if (filters.account && accountNameOf(entry) !== filters.account) return false;
    if (filters.dir && entryDirection(entry) !== filters.dir) return false;
    if (filters.category && String(entry.category || "").trim() !== filters.category) return false;
    if (query) {
      const presentation = bookkeepingVendorPresentation(entry);
      const haystack = [
        entry.counterparty, presentation.canonicalCounterparty, rowDescription(entry, presentation),
        entry.description, entry.statementRef, entry.subtype,
        entry.category, entry.period, entry.comment, entry.amount, entry.amountEur, entry.statementAmount,
        entry.missingReceipt ? MISSING_RECEIPT_LABEL : "",
      ].join(" ").toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

const byDateAsc = (a, b) =>
  cashDate(a).localeCompare(cashDate(b)) ||
  String(a.sourceKey || a.id || a.bankKey).localeCompare(String(b.sourceKey || b.id || b.bankKey), undefined, { numeric: true });

export function displayRowCount(entries = []) {
  return entries.reduce((count, entry) => {
    const allocations = Array.isArray(entry?.allocations) ? entry.allocations.length : 0;
    return count + Math.max(allocations, 1);
  }, 0);
}

export function readableTransactionDescription(entry) {
  const raw = String(entry?.description || "").trim();
  if (entry?.sponsorDealId && raw === `Sponsor payment for deal ${entry.sponsorDealId}`) {
    return "Sponsor payment";
  }
  return raw;
}

const MISSING_DRAFT_DESCRIPTION = "No description yet — add one in review";

/**
 * The text a row shows under its counterparty. A pending draft's description is
 * the parser's finding: when there is none, say so rather than borrow the vendor
 * or category fallback that stands in for verified rows.
 */
export function rowDescription(entry, presentation = bookkeepingVendorPresentation(entry)) {
  return readableTransactionDescription(entry)
    || (entry?.pendingInvoiceDraft ? MISSING_DRAFT_DESCRIPTION : presentation.description);
}

export function pendingInvoiceEntry(invoice) {
  if (!invoice || invoice.status !== "pending") return null;
  const fields = invoice.fields || {};
  const receivedDate = cashDate({ transactionDate: invoice.createdAt });
  // A supplier credit stays contra-expense: entryType expense with the
  // Refund subtype preserved (or restored from credit_note metadata when
  // the draft subtype is still empty). Display sign is positive via
  // isSupplierCreditEntry; descriptions alone never mark a refund.
  const supplierCredit = isSupplierCreditInvoice(invoice);
  return {
    id: `invoice-draft:${invoice.id}`,
    invoiceDraftId: invoice.id,
    pendingInvoiceDraft: true,
    invoiceStatus: invoice.status,
    transactionDate: fields.transactionDate || receivedDate,
    paidDate: fields.paidDate || "",
    useReceivedDate: !fields.transactionDate && !fields.paidDate && Boolean(receivedDate),
    counterparty: fields.counterparty || "Unidentified provider",
    description: fields.description || "",
    amount: fields.amount || "",
    currency: fields.currency || "EUR",
    amountEur: fields.amountEur,
    vatAmount: fields.vatAmount,
    vatEur: fields.vatAmountEur,
    reverseCharge: fields.reverseCharge,
    entryType: "expense",
    subtype: supplierCredit ? "Refund" : fields.subtype || "",
    category: fields.category || "",
    statementRef: fields.statementRef || "",
    invoiceNumber: fields.invoiceNumber || "",
    documentArtifactId: invoice.source?.artifactId || "",
    invoiceId: invoice.id,
  };
}

// Months newest first; inside a month the sheet's order (oldest first).
export function groupByMonth(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const month = monthOf(entry);
    (groups.get(month) ?? groups.set(month, []).get(month)).push(entry);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : b.localeCompare(a)))
    .map(([month, rows]) => {
      const sorted = [...rows].sort(byDateAsc);
      let moneyIn = 0, moneyOut = 0, unconverted = 0;
      for (const entry of sorted) {
        if (!countsInLedgerTotals(entry)) continue;
        const value = eurValue(entry);
        if (value === null) unconverted += 1;
        // Mirror Finance contra-expense totals: a supplier credit is
        // neither money in nor money out (and never revenue), even when
        // the refund exceeds the month's expenses.
        else if (isSupplierCreditEntry(entry)) continue;
        else if (value >= 0) moneyIn += cents(value);
        else moneyOut += cents(value);
      }
      return { month, entries: sorted, moneyIn: moneyIn / 100, moneyOut: moneyOut / 100, unconverted };
    });
}

function signedAmount(value, currency) {
  if (value === null) return "";
  const text = formatAmount(Math.abs(value), currency);
  return value < 0 ? `−${text}` : `+${text}`;
}

function amountClass(value) {
  if (!Number.isFinite(value) || value === 0) return "";
  return value > 0 ? " bk-amount--positive" : " bk-amount--negative";
}

function ledgerAmountCellMarkup(entry, eur, missingTitle, e) {
  const original = originalValue(entry);
  const originalText = signedAmount(original, entry.currency);
  const originalTitle = eur !== null && originalText ? ` title="Original ${e(originalText)}"` : "";
  return html`<td class="bk-col-money bk-col-eur${amountClass(eur ?? original)}"${originalTitle}>${eur === null
    ? html`<span class="bk-unconverted" title="${e(missingTitle)}">${e(originalText || "EUR?")}</span>`
    : e(signedAmount(eur, "EUR"))}</td>`;
}

function ledgerVatEur(entry) {
  if (!entry) return null;
  if (filled(entry.vatEur) && Number.isFinite(Number(entry.vatEur))) return Number(entry.vatEur);
  const currency = String(entry.vatCurrency || entry.currency || "EUR").toUpperCase();
  if (currency === "EUR" && filled(entry.vatAmount) && Number.isFinite(Number(entry.vatAmount))) return Number(entry.vatAmount);
  return null;
}

export function vatPresentation(entry) {
  if (!entry) return "";
  const eurVat = ledgerVatEur(entry);
  if (eurVat !== null) return formatAmount(eurVat, "EUR");
  if (entry.vatAmount !== null && entry.vatAmount !== undefined && String(entry.vatAmount).trim() !== "")
    return formatAmount(entry.vatAmount, entry.vatCurrency || entry.currency || "EUR");
  if (entry.reverseCharge) return "Reverse charge";
  return "";
}

/** Hover text for the VAT cell: reverse-charge rows explain themselves. */
export function vatTitle(entry, text) {
  if (entry?.reverseCharge) return "Reverse charge — VAT is accounted by the recipient";
  return text || "";
}

// The cash date is primary; the source transaction date remains in the record.
function dateCell(entry, e) {
  const date = cashDate(entry);
  if (!date) return "—";
  return html`<time datetime="${e(date)}"${entry.useReceivedDate ? ' title="Invoice received date"' : ""}>${e(ledgerDate(date))}</time>`;
}

function selectMarkup({ id, field, label, value, options, e }) {
  const current = String(value ?? "").trim();
  const list = current && !options.some((o) => o === current) ? [...options, current] : options;
  return html`<select class="bk-inline-select" data-inline-field="${field}" data-id="${e(id)}" aria-label="${e(label)}">
      <option value=""${current ? "" : " selected"}>—</option>
      ${list.map((option) => html`<option value="${e(option)}"${option === current ? " selected" : ""}>${e(option)}</option>`).join("")}
    </select>`;
}

const icon = {
  receipt: '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4">'
    + '<path d="M4 1.5h8v13l-2-1.2-2 1.2-2-1.2-2 1.2z" stroke-linejoin="round"/>'
    + '<path d="M6 5.5h4M6 8h4" stroke-linecap="round"/></svg>',
  pdf: '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4">'
    + '<path d="M4 1.5h5.5L13 5v9.5H4z" stroke-linejoin="round"/>'
    + '<path d="M9.5 1.5V5H13" stroke-linejoin="round"/>'
    + '<path d="M6 8.5h4M6 11h3" stroke-linecap="round"/></svg>',
  bank: '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4">'
    + '<path d="M2 6 8 2.5 14 6" stroke-linecap="round" stroke-linejoin="round"/>'
    + '<path d="M3.5 6.5V12M6.5 6.5V12M9.5 6.5V12M12.5 6.5V12M2.5 12.5h11" stroke-linecap="round"/></svg>',
  missing: '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4">'
    + '<path d="M4 1.5h5.5L13 5v9.5H4z" stroke-linejoin="round" stroke-dasharray="2 1.6"/>'
    + '<path d="M6.5 9.5h3" stroke-linecap="round"/></svg>',
  pending: '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4">'
    + '<circle cx="8" cy="8" r="6"/>'
    + '<path d="M8 4.8V8l2.2 1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

// Invoice cell: always one control on the same axis. Attached -> one PDF icon
// (with a count when several); missing -> one muted dashed icon.
function invoiceCellMarkup(documents, hasAttachedFlag, e, txId) {
  const count = documents.length;
  if (count === 1) {
    const [document] = documents;
    const label = document.originalFilename || "invoice or receipt PDF";
    return html`<button type="button" class="dk-icon-button dk-icon-button--sm bk-cell-icon bk-cell-icon--invoice bk-evidence-view" data-view-document="${e(document.id)}"
        aria-label="View ${e(label)}" title="${e(label)}">${icon.pdf}</button>`;
  }
  if (count > 1)
    return html`<button type="button" class="dk-icon-button dk-icon-button--sm bk-cell-icon bk-cell-icon--invoice bk-evidence-view" data-open-tx="${e(txId)}"
        aria-label="${count} invoices attached, open details" title="${count} invoices attached">${icon.pdf}<span class="bk-cell-icon__count">${count}</span></button>`;
  if (hasAttachedFlag)
    return html`<span class="bk-cell-icon bk-cell-icon--invoice" title="Invoice attached" aria-label="Invoice attached">${icon.receipt}</span>`;
  return html`<span class="bk-cell-icon bk-cell-icon--missing" title="No invoice attached" aria-label="No invoice attached">${icon.missing}</span>`;
}

// Account cell: bank icon (opens the statement when matched), a muted bank
// icon with the account name in the tooltip when there is only a label, and
// a dash when there is nothing.
function accountCellMarkup(account, accountDoc, e, statementId) {
  const title = accountDoc?.statementPeriod ? `${account} — open ${accountDoc.statementPeriod} statement` : account;
  if (accountDoc?.statementDocumentId)
    return html`<button type="button" class="dk-icon-button dk-icon-button--sm bk-cell-icon bk-account-view" data-view-document="${e(accountDoc.statementDocumentId)}"
        aria-label="${e(title)}" title="${e(title)}">${icon.bank}</button>`;
  if (statementId)
    return html`<button type="button" class="dk-icon-button dk-icon-button--sm bk-cell-icon bk-account-view" data-view-bank-statement="${e(statementId)}"
        aria-label="${e(account)} — open statement" title="${e(account)} — open statement">${icon.bank}</button>`;
  if (account)
    return html`<span class="bk-cell-icon bk-cell-icon--quiet" title="${e(account)}" aria-label="${e(account)}">${icon.bank}</span>`;
  return html`<span class="bk-cell-icon bk-cell-icon--empty" aria-label="No account" title="No account">—</span>`;
}

function sponsorDealLink(entry, counterparty, e) {
  if (!entry.sponsorDealId) return "";
  return html`<a class="bk-who__deal"
    href="${e(sponsorRecordPath("deal", entry.sponsorDealId))}" data-deal-link
    aria-label="Open sponsor deal for ${e(counterparty)}" title="Open sponsor deal">Deal</a>`;
}

export function ledgerRowMarkup(entry, { hasEvidence, hasInvoice = () => false, vocab, selectedId, financeEntry, statementLinks = new Map(), e }) {
  const isDraft = Boolean(entry.pendingInvoiceDraft);
  const net = netValue(entry, financeEntry);
  const flagged = !isDraft && needsCategory(entry);
  const presentation = bookkeepingVendorPresentation(entry);
  const counterparty = String(entry.counterparty || "").trim() || presentation.canonicalCounterparty;
  const description = rowDescription(entry, presentation);
  const showDescription = Boolean(description);
  const vat = vatPresentation(isDraft ? entry : financeEntry);
  const invoiceEvidence = isDraft ? invoiceSourceDocuments(entry) : hasInvoice(entry.id);
  const invoiceDocuments = Array.isArray(invoiceEvidence) ? invoiceEvidence : [];
  const hasInvoiceAttached = invoiceDocuments.length > 0 || invoiceEvidence === true;
  const account = resolveAccountName(entry, statementLinks);
  const accountDoc = statementLinks instanceof Map ? statementLinks.get(String(entry.id || "")) : null;
  const dealLink = sponsorDealLink(entry, counterparty, e);
  const draftStatus = isDraft
    ? html`<span class="dk-badge bk-draft-status"
        title="Unverified invoice draft — click to open invoice review">${icon.pending}<span>Pending review</span></span>`
    : "";
  const whoAnchor = isDraft
    ? html`<a class="bk-who" href="?view=invoices" data-open-invoice-review="${e(entry.invoiceDraftId)}"
        aria-label="Review pending invoice draft from ${e(counterparty)}"><span class="bk-who__name">${e(counterparty)}</span
        >${showDescription ? html`<span class="bk-who__what" title="${e(description)}">${e(description)}</span>` : ""}</a>`
    : html`<a class="bk-who" href="?tx=${encodeURIComponent(entry.id)}" data-open-tx="${e(entry.id)}"
        ><span class="bk-who__name">${e(counterparty)}</span
        >${showDescription ? html`<span class="bk-who__what" title="${e(description)}">${e(description)}</span>` : ""}</a>`;
  const whoCell = dealLink || draftStatus
    ? html`<div class="bk-who-cell">${whoAnchor}${draftStatus}${dealLink}</div>`
    : whoAnchor;
  return html`<tr class="bk-row${isDraft ? " bk-row--pending-draft" : ""}${flagged ? " is-uncategorised" : ""}"
      ${isDraft ? `data-pending-invoice="${e(entry.invoiceDraftId)}"` : `data-tx="${e(entry.id)}"`}${!isDraft && entry.id === selectedId ? ' aria-selected="true"' : ""}>
      <td class="bk-col-date">${dateCell(entry, e)}</td>
      <td class="bk-col-who">${whoCell}</td>
      ${ledgerAmountCellMarkup(entry, net, "No EUR value recorded yet — convert it before the report", e)}
      <td class="bk-col-vat"${vat ? ` title="${e(vatTitle(isDraft ? entry : financeEntry, vat))}"` : ""}>${e(vat || "—")}</td>
      ${CLASSIFICATION_FIELDS.map(({ field, label }) => isDraft
        ? html`<td class="bk-col-class bk-col-${field}">${e(entry[field] || "—")}</td>`
        : html`<td class="bk-col-class bk-col-${field}">${selectMarkup({
            id: entry.id, field, label: `${label} for ${entry.counterparty || "transaction"}`,
            value: entry[field], options: vocab[field] || [], e,
          })}</td>`).join("")}
      <td class="bk-col-flag">${invoiceCellMarkup(invoiceDocuments, hasInvoiceAttached, e, entry.id)}</td>
      <td class="bk-col-account">${accountCellMarkup(account, accountDoc, e)}</td>
    </tr>`;
}

function bankOnlyRowMarkup(entry, e) {
  const eur = eurValue(entry);
  const original = originalValue(entry);
  const originalText = signedAmount(original, entry.currency);
  const status = entry.missingReceipt ? MISSING_RECEIPT_LABEL : `${entry.reconciliationLabel} · ${entry.reconciliationState}`;
  const description = entry.description;
  const statementValue = entry.statementCurrency && entry.statementCurrency !== "EUR"
    ? signedValue(entry, entry.statementAmount) : null;
  const statementText = signedAmount(statementValue, entry.statementCurrency);
  const shownAmount = eur === null ? statementText || originalText : signedAmount(eur, "EUR");
  const moneyTitle = [
    originalText && (eur !== null || statementText) ? `Original ${originalText}` : "",
    eur !== null && statementText ? `Statement ${statementText}` : "",
  ].filter(Boolean).join(" · ");
  // A confirmed bank fee already shows its source description plus Type/Category
  // columns; the generated middle caption is redundant. Proof-needed hints stay
  // actionable, as do other confirmed statement kinds.
  const hideStatus = entry.reconciliationLabel === "Bank fee" && entry.reconciliationState === "confirmed";
  return html`<tr class="bk-row bk-row--statement-only" data-bank-only="${e(entry.bankKey)}">
      <td class="bk-col-date">${dateCell(entry, e)}</td>
      <td class="bk-col-who">
        <span class="bk-who">
          <span class="bk-who__name">${e(entry.counterparty)}</span>
          ${description ? html`<span class="bk-who__what" title="${e(description)}">${e(description)}</span>` : ""}
          ${hideStatus ? "" : html`<span class="bk-who__what bk-statement-status">${e(status)}</span>`}
        </span>
      </td>
      <td class="bk-col-money bk-col-eur${amountClass(eur ?? statementValue ?? original)}"${moneyTitle ? ` title="${e(moneyTitle)}"` : ""}>${eur === null
        ? html`<span class="bk-unconverted" title="${e(moneyTitle || "No EUR value recorded for this statement row")}">${e(shownAmount || "EUR?")}</span>`
        : e(shownAmount)}</td>
      <td class="bk-col-vat">—</td>
      ${CLASSIFICATION_FIELDS.map(({ field }) => html`<td class="bk-col-class bk-col-${field}">${e(entry[field] || "")}</td>`).join("")}
      <td class="bk-col-flag">${entry.missingReceipt
        ? html`<span class="bk-cell-icon bk-cell-icon--missing" title="${MISSING_RECEIPT_LABEL}" aria-label="${MISSING_RECEIPT_LABEL}">${icon.missing}</span>`
        : html`<span class="bk-cell-icon bk-cell-icon--quiet"
          title="Bank statement line, no invoice needed" aria-label="Bank statement line">${icon.bank}</span>`}</td>
      <td class="bk-col-account">${accountCellMarkup(entry.missingReceipt ? resolveAccountName(entry) : accountOf(entry), null, e, entry.statementId)}</td>
    </tr>`;
}

function allocationLedgerEntry(entry, allocation) {
  const vatCurrency = String(allocation.vatCurrency || allocation.currency || entry.currency || "EUR")
    .trim()
    .toUpperCase();
  const vatEur = vatCurrency === "EUR" ? allocation.vatAmount : undefined;
  return {
    ...entry,
    ...allocation,
    vatAmount: allocation.vatAmount,
    vatCurrency: allocation.vatCurrency,
    vatEur,
    reverseCharge: allocation.reverseCharge,
    transactionDate: entry.transactionDate,
    paidDate: entry.paidDate,
    currency: allocation.currency || entry.currency,
    entryType: entry.entryType,
  };
}

function allocationChildMarkup(entry, allocation, { getAllocationDocument = () => null, statementLinks = new Map(), e }) {
  const child = allocationLedgerEntry(entry, allocation);
  const net = netValue(child, child);
  const vat = vatPresentation(child);
  const document = getAllocationDocument(entry, allocation);
  const accountName = resolveAccountName(entry, statementLinks);
  const statementLink = statementLinks instanceof Map ? statementLinks.get(String(entry.id || "")) : null;
  const pdfAction = invoiceCellMarkup(document ? [document] : [], false, e, entry.id);
  const counterparty = allocation.counterparty || entry.counterparty || "";
  const dealLink = sponsorDealLink(entry, counterparty, e);
  const paymentLink = html`<a class="bk-who" href="?tx=${encodeURIComponent(entry.id)}" data-open-tx="${e(entry.id)}"
          aria-label="Open original payment for ${e(counterparty || "invoice")}">
          <span class="bk-who__name">${e(counterparty)}</span>
          <span class="bk-who__what" title="${e(allocation.description || "")}">${e(allocation.description || "")}</span>
        </a>`;
  return html`<tr class="bk-row bk-row--allocation-child" data-allocation-parent="${e(entry.id)}" data-allocation-document="${e(allocation.documentId || "")}">
      <td class="bk-col-date">${dateCell(child, e)}</td>
      <td class="bk-col-who">${dealLink ? html`<div class="bk-who-cell">${paymentLink}${dealLink}</div>` : paymentLink}</td>
      ${ledgerAmountCellMarkup(child, net, "No EUR value recorded for this invoice allocation", e)}
      <td class="bk-col-vat"${vat ? ` title="${e(vatTitle(child, vat))}"` : ""}>${e(vat || "—")}</td>
      ${CLASSIFICATION_FIELDS.map(({ field }) => html`<td class="bk-col-class bk-col-${field}">${e(allocation[field] || "")}</td>`).join("")}
      <td class="bk-col-flag">${pdfAction}</td>
      <td class="bk-col-account">${accountCellMarkup(accountName, statementLink, e)}</td>
    </tr>`;
}

export function ledgerHeadMarkup() {
  return html`<thead>
      <tr>
        <th scope="col" class="bk-col-date">Date</th>
        <th scope="col" class="bk-col-who">Counterparty · what</th>
        <th scope="col" class="bk-col-money bk-col-eur">Net</th>
        <th scope="col" class="bk-col-vat">VAT</th>
        ${CLASSIFICATION_FIELDS.map(({ field, label }) => html`<th scope="col" class="bk-col-class bk-col-${field}">${label}</th>`).join("")}
        <th scope="col" class="bk-col-flag">Invoice</th>
        <th scope="col" class="bk-col-account">Account</th>
      </tr>
    </thead>`;
}

const COLUMN_COUNT = 8;

function monthTotalsRowMarkup(group, financeEntriesById, e) {
  let net = 0, vat = 0;
  for (const entry of group.entries) {
    if (!countsInLedgerTotals(entry)) continue;
    if (entry.reconciliationOnly) {
      net += cents(eurValue(entry) ?? 0);
      continue;
    }
    const allocations = Array.isArray(entry.allocations) ? entry.allocations : [];
    if (allocations.length) {
      for (const allocation of allocations) {
        const child = allocationLedgerEntry(entry, allocation);
        net += cents(netValue(child, child) ?? 0);
        vat += cents(ledgerVatEur(child) ?? 0);
      }
    } else {
      const financeEntry = financeEntriesById.get(entry.id);
      net += cents(netValue(entry, financeEntry) ?? 0);
      vat += cents(ledgerVatEur(financeEntry) ?? 0);
    }
  }
  const { moneyIn } = group;
  const moneyOut = Math.abs(group.moneyOut);
  const cashTotal = (cents(moneyIn) - cents(moneyOut)) / 100;
  const signedNet = net / 100;
  return html`<tr class="bk-month__column-totals">
      <th colspan="2" scope="row" data-month-total="${e(group.month)}"
        title="Totals for the rows shown, excluding pending drafts and statement lines awaiting receipts">
        <span class="bk-month__totals-label">Total</span>
      </th>
      <td class="bk-col-money bk-col-eur${amountClass(signedNet)}" title="Net column total">${e(formatAmount(signedNet, "EUR"))}</td>
      <td class="bk-col-vat" title="VAT column total in EUR">${e(formatAmount(vat / 100, "EUR"))}</td>
      <td colspan="${COLUMN_COUNT - 4}" class="bk-month__totals-spacer"></td>
    </tr>
    <tr class="bk-month__totals-row">
      <td colspan="${COLUMN_COUNT}" class="bk-month__totals-cash">
        <span class="bk-month__totals-figures">
          <span>Cash incl. VAT</span>
          <span class="bk-month__totals-figure">Money in <span class="dk-mono${amountClass(moneyIn)}">${e(formatAmount(moneyIn, "EUR"))}</span></span>
          <span class="bk-month__totals-figure">Money out <span class="dk-mono${amountClass(-moneyOut)}">${e(formatAmount(moneyOut, "EUR"))}</span></span>
          <span class="bk-month__totals-figure" title="Money in minus money out">Grand total
            <span class="dk-mono${amountClass(cashTotal)}">${e(formatAmount(cashTotal, "EUR"))}</span></span>
          ${group.unconverted ? html`<span>${group.unconverted} without EUR</span>` : ""}
        </span>
      </td>
    </tr>`;
}

export function ledgerTableMarkup({
  groups,
  hasEvidence,
  hasInvoice = () => false,
  getAllocationDocument = () => null,
  vocab,
  selectedId,
  financeEntriesById = new Map(),
  // A single-month lens already names the month in the period navigator, so
  // the in-table month group head would repeat it in every section.
  hideGroupHead = false,
  statementLinks = new Map(),
  e,
}) {
  const body = groups.map((group) => {
    const visibleRowCount = displayRowCount(group.entries);
    return html`<tbody class="bk-month" data-month="${e(group.month)}">
        ${hideGroupHead ? "" : html`<tr class="bk-month__head">
          <th scope="rowgroup" colspan="${COLUMN_COUNT}">
            <span class="bk-month__title">${e(group.month ? monthLabel(group.month) : "No date")}</span>
            <span class="bk-month__count dk-mono">${visibleRowCount}</span>
          </th>
        </tr>`}
        ${group.entries.map((entry) => {
          if (entry.reconciliationOnly) return bankOnlyRowMarkup(entry, e);
          const allocations = Array.isArray(entry.allocations) ? entry.allocations : [];
          if (allocations.length) {
            return allocations
              .map((allocation) => allocationChildMarkup(entry, allocation, { getAllocationDocument, statementLinks, e }))
              .join("");
          }
          return ledgerRowMarkup(entry, { hasEvidence, hasInvoice, vocab, selectedId, financeEntry: financeEntriesById.get(entry.id), statementLinks, e });
        }).join("")}
        ${monthTotalsRowMarkup(group, financeEntriesById, e)}
      </tbody>`;
  }).join("");
  return html`<table class="bk-table">${ledgerHeadMarkup()}${body}</table>`;
}

export function emptyLedgerMarkup({ lensTitle, filtered, latest, e }) {
  if (filtered)
    return html`<div class="dk-empty dk-empty--compact">
        <p class="dk-empty__title">No transactions match these filters</p>
        <p class="dk-empty__desc"><button type="button" class="dk-button dk-button--secondary dk-button--sm" data-clear-filters>Clear filters</button></p>
      </div>`;
  return html`<div class="dk-empty dk-empty--compact">
      <p class="dk-empty__title">No transactions recorded for ${e(lensTitle)}</p>
      ${latest ? html`<p class="dk-empty__desc">The latest recorded transaction is from ${e(ledgerDate(latest))}.</p>` : ""}
    </div>`;
}

const capitalize = (text) => String(text || "").replace(/^./, (letter) => letter.toUpperCase());

/**
 * Suggested matches for the open transaction: unattached invoices or receipts
 * whose date, amount or provider fit, and sponsor deals still waiting for this
 * money or holding a payment recorded before this row existed. Each is a suggestion the operator confirms.
 */
export function suggestionsMarkup({ suggestions, humanize, e }) {
  if (!suggestions) return html`<p class="bk-suggest__none">Looking for matches…</p>`;
  const documents = suggestions.documents || [];
  const deals = suggestions.sponsor?.deals || [];
  if (!documents.length && !deals.length)
    return html`<p class="bk-suggest__none">No matching invoice or sponsor deal found.</p>`;
  const why = (reasons) => e(capitalize((reasons || []).join(", ")));
  const documentItems = documents.map((item) => {
    const facts = item.facts || {};
    const type = humanize ? humanize(item.documentType || "document") : String(item.documentType || "document");
    const parts = [facts.counterparty, facts.amount ? formatAmount(facts.amount, facts.currency) : "", facts.transactionDate ? ledgerDate(facts.transactionDate) : ""]
      .filter(Boolean)
      .map((part) => e(part));
    return html`<li class="bk-suggest">
        <div class="bk-suggest__text">
          <span class="bk-suggest__name">${e(type)}${parts.length ? html` · ${parts.join(" · ")}` : ""}</span>
          <span class="bk-suggest__why">${why(item.reasons)}</span>
        </div>
        <div class="bk-suggest__actions">
          <button type="button" class="dk-button dk-button--secondary dk-button--sm" data-view-document="${e(item.id)}">View</button>
          <button type="button" class="dk-button dk-button--primary dk-button--sm" data-attach-suggestion="${e(item.id)}">Attach</button>
        </div>
      </li>`;
  });
  const dealItems = deals.map((deal) => html`<li class="bk-suggest">
      <div class="bk-suggest__text">
        <span class="bk-suggest__name">Sponsor deal · ${e(deal.organizationName || "Sponsor")}${deal.dealTitle ? html` · ${e(deal.dealTitle)}` : ""}${
          Number(deal.outstanding) > 0 ? html` · ${e(formatAmount(deal.outstanding, deal.currency))} outstanding` : ""}</span>
        <span class="bk-suggest__why">${why(deal.reasons)}. Link the payment in the deal.</span>
      </div>
      <div class="bk-suggest__actions">
        <a class="dk-button dk-button--secondary dk-button--sm" href="${e(sponsorRecordPath("deal", deal.dealId))}">Open deal</a>
      </div>
    </li>`);
  return html`<ul class="bk-suggests">${[...documentItems, ...dealItems].join("")}</ul>`;
}

/**
 * Suggestions per transaction, fetched when its details open and dropped
 * whenever attachments change. `holder(id)` is the element to fill, or null
 * once another transaction is open.
 */
export function suggestionLoader({ load, holder, render }) {
  const cache = new Map();
  const fill = (id) => {
    const target = holder(id);
    if (target) target.innerHTML = render(cache.get(id) || null);
  };
  return {
    clear: () => cache.clear(),
    show(id) {
      if (cache.has(id)) return fill(id);
      load(id)
        .then((result) => {
          cache.set(id, result);
          fill(id);
        })
        .catch(() => {
          const target = holder(id);
          if (target) target.textContent = "Suggestions are unavailable right now.";
        });
    },
  };
}
