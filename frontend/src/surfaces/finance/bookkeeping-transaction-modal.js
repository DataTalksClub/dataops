import { createDisclosureMemory } from "../../core/record.js";
import {
  bookkeepingTransactionDialogMarkup,
  bookkeepingTransactionMissingMarkup,
  bookkeepingTransactionSummaryMarkup,
} from "./bookkeeping-transaction-dialog.js";
import {
  loadTransactionStatementContext,
  pairTransactionWithStatementRow,
} from "./bookkeeping-statement.js";

// What a person typed or chose in the dialog, kept across a rerender (the
// statement and the suggestions arrive after the dialog opens).
function heldInput(dialog) {
  const what = dialog.querySelector?.('[data-what-form] [name="description"]');
  const candidate = dialog.querySelector?.("[data-statement-candidate]");
  const active = globalThis.document?.activeElement;
  return {
    what: what && what.value !== what.defaultValue ? what.value : null,
    whatFocused: Boolean(what) && active === what,
    caret: what && active === what ? [what.selectionStart, what.selectionEnd] : null,
    candidate: candidate?.value || "",
    scrollTop: dialog.querySelector?.(".dk-dialog__body")?.scrollTop || 0,
  };
}

function restoreInput(dialog, held) {
  const what = dialog.querySelector?.('[data-what-form] [name="description"]');
  if (what && held.what !== null) what.value = held.what;
  if (what && held.whatFocused) {
    what.focus();
    if (held.caret) what.setSelectionRange?.(held.caret[0], held.caret[1]);
  }
  const candidate = dialog.querySelector?.("[data-statement-candidate]");
  if (candidate && held.candidate && [...(candidate.options || [])].some((option) => option.value === held.candidate))
    candidate.value = held.candidate;
  const body = dialog.querySelector?.(".dk-dialog__body");
  if (body && held.scrollTop) body.scrollTop = held.scrollTop;
}

export function createBookkeepingTransactionModal({
  dialog,
  request,
  workApiUrl,
  api,
  escapeHtml,
  formatAmount,
  humanize,
  suggestions,
  getSelectedId,
  getEntry,
  getFinanceEntry = () => null,
  getAttached,
  getAccountName = () => "",
  openDocument,
  refreshEvidence,
  onStatementLinked,
  saveField,
  onTransactionUpdated,
  getReview = () => null,
  markReviewed,
  unmarkReviewed,
  safeAction,
  setStatus,
  onClose,
}) {
  const statementContexts = new Map();
  const statementReads = new Set();
  const suggestionReads = new Set();
  const disclosures = createDisclosureMemory();
  const titleId = dialog.getAttribute?.("aria-labelledby") || "bookkeeping-transaction-dialog-title";
  let renderedId = "";

  function paint(title, content) {
    dialog.innerHTML = bookkeepingTransactionDialogMarkup({ title, content, titleId, escape: escapeHtml });
    if (!dialog.open) dialog.showModal?.();
  }

  function render(entry) {
    if (!entry) {
      dialog.close?.();
      dialog.innerHTML = "";
      renderedId = "";
      return;
    }
    const attached = getAttached(entry.id);
    const finance = getFinanceEntry(entry.id);
    const statement = statementContexts.get(entry.id);
    const held = renderedId === entry.id && dialog.open ? heldInput(dialog) : null;
    const record = bookkeepingTransactionSummaryMarkup({
      transaction: { ...entry, vatEur: finance?.vatEur ?? entry.vatEur },
      invoices: attached,
      statementLink: statement?.statementLink || null,
      statementCandidates: statement?.statementCandidates || [],
      statementPending: !statement,
      statementError: statement?.error || "",
      suggestions: suggestions.get?.(entry.id) || null,
      accountName: getAccountName(entry),
      review: getReview(entry.id),
      editableWhat: typeof saveField === "function",
      humanize,
      isOpen: (key) => disclosures.isOpen(entry.id, key, false),
      escape: escapeHtml,
      formatAmount,
    });
    paint(entry.counterparty || "Unknown", record);
    renderedId = entry.id;
    if (held) restoreInput(dialog, held);
    const again = () => {
      if (getSelectedId() === entry.id && dialog.open) render(getEntry(entry.id) || entry);
    };
    // Each read is asked for once per open record; its answer repaints the record.
    if (suggestions.get && !suggestions.get(entry.id) && !suggestionReads.has(entry.id)) {
      suggestionReads.add(entry.id);
      suggestions.ensure(entry.id).then(() => {
        suggestionReads.delete(entry.id);
        again();
      });
    }
    if (!statement && !statementReads.has(entry.id)) {
      statementReads.add(entry.id);
      loadTransactionStatementContext(entry, { request, workApiUrl })
        .then((context) => statementContexts.set(entry.id, context))
        .catch((error) => statementContexts.set(entry.id, { error: error.message || "request failed", statementCandidates: [] }))
        .then(() => {
          statementReads.delete(entry.id);
          again();
        });
    }
  }

  /** The address names a transaction the ledger does not have. */
  function renderMissing() {
    renderedId = "";
    paint("Transaction not found", bookkeepingTransactionMissingMarkup());
  }

  dialog.addEventListener("close", (...args) => {
    renderedId = "";
    onClose?.(...args);
  });
  // A row a person opened stays open when the record repaints.
  dialog.addEventListener("toggle", (event) => {
    const key = event.target?.dataset?.txDisclosure;
    if (key && renderedId) disclosures.set(renderedId, key, Boolean(event.target.open));
  }, true);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog || event.target.closest("[data-close-transaction-dialog]")) {
      dialog.close();
      return;
    }
    if (event.target.closest("[data-mark-reviewed]")) safeAction(() => markReviewed(getSelectedId()), "Could not mark the row reviewed");
    if (event.target.closest("[data-unmark-reviewed]")) safeAction(() => unmarkReviewed(getSelectedId()), "Could not set the row back to pending");
    const documentId = event.target.closest("[data-view-document]")?.dataset.viewDocument;
    if (documentId) safeAction(() => openDocument(documentId), "Could not open the file");
    const suggested = event.target.closest("[data-attach-suggestion]");
    if (suggested) safeAction(async () => {
      await api("/links", {
        method: "POST",
        body: JSON.stringify({ documentId: suggested.dataset.attachSuggestion, transactionId: getSelectedId(), coverageType: "evidence" }),
      });
      suggestions.clear?.();
      await refreshEvidence();
      render(getEntry(getSelectedId()));
      setStatus("Attached the invoice.");
    }, "Could not attach the invoice");
    if (event.target.closest("[data-retry-statement-link]")) {
      statementContexts.delete(getSelectedId());
      render(getEntry(getSelectedId()));
    }
    if (event.target.closest("[data-link-statement-row]")) safeAction(async () => {
      const id = getSelectedId();
      const candidateKey = dialog.querySelector("[data-statement-candidate]")?.value;
      const candidate = (statementContexts.get(id)?.statementCandidates || []).find((row) => row.bankKey === candidateKey);
      if (!candidate) return;
      await pairTransactionWithStatementRow(id, candidate, { request, workApiUrl });
      onStatementLinked?.();
      statementContexts.delete(id);
      render(getEntry(id));
      setStatus("Linked to the statement line.");
    }, "Could not link the statement line");
  });
  dialog.addEventListener("submit", (event) => {
    const whatForm = event.target.closest("[data-what-form]");
    if (!whatForm || typeof saveField !== "function") return;
    event.preventDefault();
    const id = getSelectedId();
    const input = whatForm.elements?.description;
    if (!id || !input) return;
    const submitButton = whatForm.querySelector('button[type="submit"]');
    if (submitButton) submitButton.disabled = true;
    safeAction(async () => {
      try {
        const result = await saveField(id, "description", input.value);
        if (result?.error) {
          setStatus(result.error);
          return;
        }
        if (result?.unchanged) {
          setStatus("No changes to save.");
          return;
        }
        const saved = result?.saved || getEntry(id);
        onTransactionUpdated?.(saved);
        renderedId = "";
        render(saved);
        setStatus("Saved What.");
      } finally {
        if (submitButton) submitButton.disabled = false;
      }
    }, "Could not save What");
  });

  return { render, renderMissing };
}
