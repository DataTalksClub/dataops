// A bank statement line that has no transaction, as a record page at
// /bookkeeping/statement-lines/<month>/<key>: the same page a transaction and
// a forwarded invoice open as. A line recorded in reconciliation (a bank fee,
// a transfer, an owner withdrawal) says so and has nothing left to do; a line
// that still waits for its receipt takes the PDF here and becomes a posted
// transaction, which opens in its place.
import { recordLayout, recordSkeletonMarkup } from "../../core/record.js";
import { createBookkeepingEvidence } from "./bookkeeping-evidence.js";
import { formatAmount, ledgerDate } from "./bookkeeping-format.js";
import { accountLabel } from "./bookkeeping-statement.js";
import { transactionPath } from "./bookkeeping-paths.js";
import { createPdfUpload } from "./bookkeeping-upload.js";
import { invoicePath } from "./invoice-record.js";
import { destinationLabel } from "./bookkeeping-withdrawals.js";
import {
  BOOKKEEPING_ORIGIN, createRecordReturn, mountRecordFrame, plainClick, recordUnavailableMarkup, takeRecordOrigin,
} from "./record-page.js";

const LINE_KINDS = {
  owner_withdrawal: "Owner withdrawal",
  bank_fee: "Bank fee",
  internal_transfer: "Internal transfer",
  tk_debit: "Health insurance debit",
  tax_debit: "Tax debit",
  tax_refund: "Tax refund",
};
const text = (value) => String(value ?? "").trim();
const words = (value) => text(value).replace(/[-_]+/g, " ").replace(/^./, (first) => first.toUpperCase());
const signed = (value, currency) => `${value < 0 ? "−" : "+"}${formatAmount(Math.abs(value), currency)}`;

/** The line of a month's reconciliation view that carries this bank key, or null. */
export function statementLineRow(monthView, bankKey) {
  return (monthView?.rows || []).find((row) => String(row?.bank?.key || "") === String(bankKey)) || null;
}

/** What a statement line waits for: "invoice" (a forwarded invoice to verify), "receipt", "proof" or "". */
export function statementLineStep(row) {
  if (row.exception) return row.exception.satisfied ? "" : "proof";
  if (row.status !== "no-invoice") return "";
  return row.emailInvoiceCandidates?.length ? "invoice" : "receipt";
}

function nextMarkup(row, step) {
  const base = { attributes: "data-line-next" };
  if (step === "invoice") {
    return recordLayout.nextMarkup({
      ...base,
      text: "Verify the forwarded invoice",
      action: { label: "Open invoice", variant: "primary", href: invoicePath(row.emailInvoiceCandidates[0].invoiceId) },
    });
  }
  if (step === "receipt") {
    return recordLayout.nextMarkup({
      ...base, text: "Attach the receipt or invoice", action: { label: "Upload PDF", variant: "primary", attributes: "data-line-upload" },
    });
  }
  if (step === "proof") return recordLayout.nextMarkup({ ...base, text: text(row.missing) ? words(row.missing) : "Add the proof in reconciliation" });
  return recordLayout.nextMarkup({ ...base, idle: true, text: "Nothing left to do" });
}

/** The statement line as a record. `origin` is the way back ({ label, href }). */
export function statementLineRecordMarkup(row, escapeHtml, { origin = BOOKKEEPING_ORIGIN } = {}) {
  const e = (value) => escapeHtml(String(value ?? ""));
  const bank = row.bank || {};
  const kind = row.exception ? LINE_KINDS[row.exception.kind] || words(row.exception.kind) : "";
  const step = statementLineStep(row);
  const currency = text(bank.currency || row.currency || "EUR").toUpperCase();
  const amount = Number(bank.amount ?? row.amount);
  const original = /^[A-Z]{3}$/.test(text(bank.origCurrency)) && Number.isFinite(Number(bank.origAmount)) && text(bank.origCurrency) !== currency
    ? signed(Math.sign(amount || -1) * Math.abs(Number(bank.origAmount)), bank.origCurrency) : "";
  const date = text(bank.date || row.date).slice(0, 10);
  const title = text(bank.counterparty || row.counterparty) || kind || "Statement line";
  const state = row.exception ? { label: "Recorded", attributes: 'data-line-state="recorded"' }
    : { label: "Pending review", tone: "info", attributes: 'data-line-state="pending"' };
  const flag = step === "proof" ? { label: "Proof needed", tone: "warning", attributes: "data-line-flag" }
    : step ? { label: "No receipt", tone: "warning", attributes: "data-line-flag" } : null;
  const reference = text(bank.reference);
  const description = text(row.description);
  const destination = row.withdrawalDestination;
  const facts = recordLayout.factsMarkup([
    ["Reference", reference !== title ? reference : ""],
    ["What for", description !== reference && description !== title ? description : ""],
    ["Original amount", original ? { text: original, data: true } : ""],
    ["Sent to", destination ? destinationLabel(destination.code || destination) : ""],
    ["Evidence", row.exception?.evidence],
  ]);
  return recordLayout.markup({
    className: "bk-record-page bk-line-record",
    attributes: `data-line-record="${e(bank.key || "")}"`,
    headHtml: recordLayout.headMarkup({
      back: { label: origin.label, href: origin.href, attributes: "data-record-back" },
      context: kind ? `Statement line · ${kind}` : "Statement line",
      title,
      titleAttributes: 'tabindex="-1"',
      status: [state, flag].filter(Boolean),
      facts: [
        Number.isFinite(amount) ? { text: signed(amount, currency), data: true, attributes: "data-line-amount" } : null,
        date ? ledgerDate(date) : null,
        accountLabel(bank.accountId, currency, bank.wallet),
      ].filter(Boolean),
      secondary: bank.statementId ? [{ label: "Open statement", attributes: `data-view-bank-statement="${e(bank.statementId)}"` }] : [],
    }),
    nextHtml: nextMarkup(row, step),
    mainHtml: facts ? recordLayout.sectionMarkup({ title: "Details", bodyHtml: facts }) : "",
  });
}

export async function mountStatementLinePage(root, context, { period, bankKey }) {
  const { request, workApiUrl, escapeHtml, setRouteTitle, navigateCanonicalWorkspace } = context;
  const documentRef = root.ownerDocument || globalThis.document;
  const historyRef = context.historyRef || globalThis.history;
  const api = (path, options = {}) =>
    request(workApiUrl(`/api/bookkeeping${path}`), { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) } });
  const { page, say } = mountRecordFrame(root);
  const alive = () => root.isConnected !== false;
  const { origin, leave, replaceWith } = createRecordReturn({ cameFrom: takeRecordOrigin(historyRef), historyRef, navigateCanonicalWorkspace });
  const { viewBankStatement } = createBookkeepingEvidence({ api, request, workApiUrl });
  const uploadPdf = createPdfUpload({ api, request, workApiUrl });
  const monthUrl = workApiUrl(`/api/reconcile/months/${encodeURIComponent(period)}`);
  let row = null;

  const picker = documentRef.createElement("input");
  picker.type = "file";
  picker.accept = "application/pdf,.pdf";
  picker.hidden = true;
  picker.setAttribute("aria-label", "Receipt or invoice PDF");
  picker.dataset.lineFile = "";
  root.append(picker);

  async function load() {
    say();
    row = null;
    page.innerHTML = recordSkeletonMarkup("Loading statement line");
    const unavailable = (missing, message) => {
      page.innerHTML = recordUnavailableMarkup({
        missing, origin, className: "bk-line-record", title: missing ? "Statement line not found" : "Statement line unavailable", message,
      }, escapeHtml);
      setRouteTitle?.(missing ? "Statement line not found" : "Statement line unavailable");
    };
    let view;
    try {
      const answer = await request(monthUrl);
      view = answer?.month || answer;
    } catch (error) {
      if (alive()) unavailable(false, `The statement line could not be loaded: ${error?.message || "request failed"}`);
      return undefined;
    }
    if (!alive()) return undefined;
    const found = statementLineRow(view, bankKey);
    if (!found) return unavailable(true, "No statement line exists at this address. Its statement may have been replaced.");
    // A line that has its transaction by now is that transaction.
    if (found.ledger?.id) return replaceWith(transactionPath(found.ledger.id));
    row = found;
    page.innerHTML = statementLineRecordMarkup(row, escapeHtml, { origin });
    setRouteTitle?.(text(row.bank?.counterparty || row.counterparty) || "Statement line");
    page.querySelector(".dk-record__title")?.focus?.({ preventScroll: true });
    return undefined;
  }

  picker.addEventListener("change", async () => {
    const [file] = picker.files || [];
    if (!file) return;
    try {
      // The receipt is stored, then the line is booked with it: one posted transaction.
      const { document } = await uploadPdf({ file, documentType: "receipt" });
      const booked = await request(`${monthUrl}/ledger`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bankKey, documentId: document.id }),
      });
      picker.value = "";
      if (alive()) replaceWith(transactionPath(booked.transaction.id));
    } catch (error) {
      if (alive()) say(`Could not attach the PDF: ${error.message}`, "danger");
    }
  });
  page.addEventListener("click", (event) => {
    const control = event.target.closest("button, a");
    if (!control) return undefined;
    if (control.matches("[data-record-retry]")) return void load();
    if (control.matches("[data-record-back]")) {
      if (!plainClick(event)) return undefined;
      event.preventDefault();
      return void leave();
    }
    if (control.dataset.viewBankStatement) {
      return void viewBankStatement(control.dataset.viewBankStatement).catch((error) => say(`Could not open the statement: ${error.message}`, "danger"));
    }
    if (control.matches("[data-line-upload]")) return void picker.click();
    return undefined;
  });

  await load();
}
