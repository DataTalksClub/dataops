// One posted transaction as a page at /bookkeeping/transactions/<id>. It
// reads its own record in one wave (the transaction with its evidence, review
// row and statement context, beside its suggestions) and never the ledger.
// Every change is made through the routes the ledger uses and the record is
// read again afterwards.
import { createDisclosureMemory, recordSkeletonMarkup } from "../../core/record.js";
import { createBookkeepingEvidence } from "./bookkeeping-evidence.js";
import { formatAmount } from "./bookkeeping-format.js";
import {
  accountOf, CLASSIFICATION_FIELDS, INVOICE_SOURCE_PREFIX, linkedEvidenceDocuments, shortAccountLabel,
} from "./bookkeeping-ledger.js";
import { pairTransactionWithStatementRow, statementLinkForTransaction, unmatchedStatementCandidates } from "./bookkeeping-statement.js";
import { transactionRecordMarkup } from "./bookkeeping-transaction-record.js";
import { createPdfUpload } from "./bookkeeping-upload.js";
import {
  createDocumentColumn, createRecordReturn, DOCUMENT_COLUMN, mountRecordFrame, plainClick, recordUnavailableMarkup, takeRecordOrigin,
} from "./record-page.js";

/** What the record endpoint answered, as the record markup takes it. */
export function transactionRecordView({ transaction, links = [], documents = [], months = [], statement = null, review = null, vocabulary = {} }) {
  const statementLink = statementLinkForTransaction(transaction, months, statement);
  const row = months.flatMap((month) => month.rows || []).find((candidate) => String(candidate?.ledger?.id || "") === String(transaction.id));
  return {
    transaction,
    invoices: linkedEvidenceDocuments(transaction, links, documents),
    statementLink,
    statementCandidates: statementLink ? [] : unmatchedStatementCandidates(transaction, months),
    accountName: statementLink?.accountLabel || shortAccountLabel(accountOf(transaction)),
    review,
    // A tax debit, or a fee or transfer recorded in reconciliation, has no invoice to attach.
    noInvoiceNeeded: Boolean(row?.tax || row?.exception?.satisfied),
    vocabulary,
  };
}

// What a person typed or chose, kept across a repaint after another action.
function heldInput(page) {
  const form = page.querySelector("[data-tx-fields]");
  if (!form || form.dataset.dirty !== "true") return null;
  return Object.fromEntries([...form.elements].filter((control) => control.name).map((control) => [control.name, control.value]));
}

export async function mountTransactionPage(root, context, id) {
  const { request, workApiUrl, escapeHtml, setRouteTitle, navigateCanonicalWorkspace, humanizeOptionLabel } = context;
  const documentRef = root.ownerDocument || globalThis.document;
  const historyRef = context.historyRef || globalThis.history;
  const api = (path, options = {}) =>
    request(workApiUrl(`/api/bookkeeping${path}`), { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) } });
  const json = (method, body) => ({ method, body: JSON.stringify(body) });
  const { page, say } = mountRecordFrame(root);
  const disclosures = createDisclosureMemory();
  const alive = () => root.isConnected !== false;
  const { origin, leave } = createRecordReturn({ cameFrom: takeRecordOrigin(historyRef), historyRef, navigateCanonicalWorkspace });
  const { viewDocument, viewBankStatement } = createBookkeepingEvidence({ api, request, workApiUrl });
  const uploadPdf = createPdfUpload({ api, request, workApiUrl });
  const path = `/transactions/${encodeURIComponent(id)}`;

  let view = null;
  let suggestions = null;
  let generation = 0;
  const primaryDocument = () => view?.invoices[0] || null;
  const pdf = createDocumentColumn({
    page, escapeHtml, alive,
    loadUrl: async () => {
      const documentId = String(primaryDocument().id);
      if (documentId.startsWith(INVOICE_SOURCE_PREFIX)) {
        return (await api(`/invoices/${encodeURIComponent(documentId.slice(INVOICE_SOURCE_PREFIX.length))}/document`)).url;
      }
      return (await api(`/documents/${encodeURIComponent(documentId)}/download?disposition=inline`)).downloadUrl;
    },
  });
  // The file picker of "Upload PDF": outside the record, so a repaint keeps it.
  const picker = documentRef.createElement("input");
  picker.type = "file";
  picker.accept = "application/pdf,.pdf";
  picker.hidden = true;
  picker.setAttribute("aria-label", "Invoice PDF");
  picker.dataset.txFile = "";
  root.append(picker);

  const form = () => page.querySelector("[data-tx-fields]");
  function recordMarkup() {
    return transactionRecordMarkup({
      ...view,
      suggestions,
      origin,
      documentHtml: DOCUMENT_COLUMN,
      humanize: humanizeOptionLabel,
      isOpen: (key) => disclosures.isOpen(id, key, false),
      escape: escapeHtml,
      formatAmount,
    });
  }
  function paint({ focus = false } = {}) {
    const held = heldInput(page);
    const shownDocument = page.querySelector("[data-tx-record]")?.dataset.txDocument || "";
    const nextDocument = String(primaryDocument()?.id || "");
    page.innerHTML = recordMarkup();
    const article = page.querySelector("[data-tx-record]");
    article.dataset.txDocument = nextDocument;
    setRouteTitle?.(view.transaction.counterparty || "Transaction");
    if (held && form()) {
      for (const [name, value] of Object.entries(held)) if (form().elements[name]) form().elements[name].value = value;
      followEdits();
    }
    if (focus) page.querySelector(".dk-record__title")?.focus?.({ preventScroll: true });
    if (shownDocument !== nextDocument) pdf.reset();
    pdf.watch(article);
  }

  function paintSuggestions() {
    // Suggestions can change the next step. Patch just those areas so the
    // editor and the document iframe stay in place while the operator uses them.
    const template = documentRef.createElement("template");
    template.innerHTML = recordMarkup();
    const next = page.querySelector("[data-tx-next]");
    const updatedNext = template.content.querySelector("[data-tx-next]");
    if (next && updatedNext && next.outerHTML !== updatedNext.outerHTML) {
      const uploadFocused = next.querySelector("[data-tx-upload]") === documentRef.activeElement;
      next.replaceWith(updatedNext);
      if (uploadFocused) updatedNext.querySelector("[data-tx-upload]")?.focus({ preventScroll: true });
    }
    const status = page.querySelector("[data-tx-suggestions]");
    const matches = template.content.querySelector("[data-tx-suggestions]");
    if (status && matches) status.replaceWith(matches);
    else status?.remove();
    const other = template.content.querySelector('[data-tx-disclosure="suggestions"]');
    if (!other) return;
    const main = page.querySelector("[data-tx-record] .dk-record__main");
    const group = main?.querySelector(".dk-disclosures");
    if (group) group.append(other);
    else main?.append(other.parentElement);
  }

  async function read({ focus = false } = {}) {
    const mine = ++generation;
    const current = () => alive() && mine === generation;
    const record = api(`${path}/record`);
    const suggested = api(`${path}/suggestions`).then((value) => value || {}, () => ({ failed: true }));
    let result;
    try {
      result = await record;
    } catch (error) {
      if (current()) throw error;
      return false;
    }
    if (!current()) return false;
    view = transactionRecordView(result);
    suggestions = { pending: true };
    paint({ focus });
    void suggested.then((value) => {
      if (!current()) return;
      suggestions = value;
      paintSuggestions();
    });
    return true;
  }
  async function load() {
    say();
    view = null;
    pdf.reset();
    page.innerHTML = recordSkeletonMarkup("Loading transaction");
    try {
      await read({ focus: true });
    } catch (error) {
      if (!alive()) return;
      const missing = error?.status === 404;
      page.innerHTML = recordUnavailableMarkup({
        missing, origin, className: "bk-tx-record",
        title: missing ? "Transaction not found" : "Transaction unavailable",
        message: missing ? "No transaction exists at this address. It may have been removed."
          : `The transaction could not be loaded: ${error?.message || "request failed"}`,
      }, escapeHtml);
      setRouteTitle?.(missing ? "Transaction not found" : "Transaction unavailable");
      return;
    }
  }
  // A change, then the record as the server now holds it, then one line that says what happened.
  async function act(change, done, failed) {
    try {
      const result = await change();
      if (result === false) return;
      if (await read()) say(done);
    } catch (error) {
      if (alive()) say(`${failed}: ${error.message}`, "danger");
    }
  }

  function followEdits() {
    const current = form();
    if (!current) return;
    current.dataset.dirty = "true";
    page.querySelector("[data-tx-save]").disabled = false;
    page.querySelector("[data-tx-unsaved]").hidden = false;
  }
  function save() {
    const current = form();
    const { transaction } = view;
    const description = current.elements.description ? current.elements.description.value.trim() : null;
    if (description === "") {
      say("What for is required.", "danger");
      current.elements.description.focus();
      return undefined;
    }
    const classification = Object.fromEntries(CLASSIFICATION_FIELDS
      .map(({ field }) => [field, current.elements[field].value.trim()])
      .filter(([field, value]) => value !== String(transaction[field] ?? "").trim()));
    const describes = description !== null && description !== String(transaction.description ?? "").trim();
    return act(async () => {
      // Type and Category have their own route: it also takes a payment a sponsor deal holds.
      if (describes) await api(path, json("PUT", { description }));
      if (Object.keys(classification).length) await api(`${path}/classification`, json("PUT", classification));
      delete current.dataset.dirty;
    }, describes || Object.keys(classification).length ? "Saved." : "", "Not saved");
  }
  const mark = (action) => api(`/review/${action}`, json("POST", { period: view.review.period, ids: [id] }));

  page.addEventListener("input", (event) => {
    if (event.target.closest("[data-tx-fields]")) followEdits();
  });
  page.addEventListener("submit", (event) => {
    if (!event.target.closest("[data-tx-fields]")) return;
    event.preventDefault();
    void save();
  });
  // A row a person opened stays open when the record repaints.
  page.addEventListener("toggle", (event) => {
    const key = event.target?.dataset?.txDisclosure;
    if (key) disclosures.set(id, key, Boolean(event.target.open));
  }, true);
  picker.addEventListener("change", () => {
    const [file] = picker.files || [];
    if (!file) return;
    void act(async () => {
      await uploadPdf({ file, documentType: "invoice", transactionId: id });
      picker.value = "";
    }, "Attached the invoice.", "Could not attach the PDF");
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
    if (!view) return undefined;
    const failedToOpen = (error) => say(`Could not open the file: ${error.message}`, "danger");
    if (control.matches("[data-record-pdf-retry]")) return void pdf.show({ again: true });
    if (control.matches("[data-tx-open-pdf]")) return void viewDocument(primaryDocument().id).catch(failedToOpen);
    if (control.dataset.viewDocument) return void viewDocument(control.dataset.viewDocument).catch(failedToOpen);
    if (control.dataset.viewBankStatement) return void viewBankStatement(control.dataset.viewBankStatement).catch(failedToOpen);
    if (control.matches("[data-tx-upload]")) return void picker.click();
    if (control.dataset.txGo) {
      const target = form()?.elements?.[control.dataset.txGo];
      target?.scrollIntoView?.({ block: "center" });
      return void target?.focus({ preventScroll: true });
    }
    if (control.matches("[data-mark-reviewed]")) return void act(() => mark("mark"), "Marked reviewed.", "Could not mark the row reviewed");
    if (control.matches("[data-unmark-reviewed]")) return void act(() => mark("undo"), "Set back to pending review.", "Could not set the row back to pending");
    if (control.dataset.attachSuggestion) {
      return void act(() => api("/links", json("POST", {
        documentId: control.dataset.attachSuggestion, transactionId: id, coverageType: "evidence",
      })), "Attached the invoice.", "Could not attach the invoice");
    }
    if (control.matches("[data-link-statement-row]")) {
      const chosen = page.querySelector("[data-statement-candidate]")?.value;
      const candidate = view.statementCandidates.find((row) => row.bankKey === chosen);
      if (!candidate) return undefined;
      return void act(() => pairTransactionWithStatementRow(id, candidate, { request, workApiUrl }),
        "Linked to the statement line.", "Could not link the statement line");
    }
    return undefined;
  });

  await load();
}
