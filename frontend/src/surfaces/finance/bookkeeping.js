import { createTuitionLoader } from "./tuition.js";
import { mountBookkeepingNavigation } from "./bookkeeping-navigation.js";
import { bookkeepingSurfaceMarkup } from "./bookkeeping-markup.js";
import {
  accountOptionsMarkup,
  documentGroupsMarkup,
} from "./bookkeeping-views.js";
import { createBookkeepingReports } from "./bookkeeping-reporting.js";
import { createBookkeepingEvidence, openPrivateDownload } from "./bookkeeping-evidence.js";
import {
  bankOnlyEntriesFromMonthViews,
  CLASSIFICATION_FIELDS,
  createBookkeepingRouter,
  emptyLedgerMarkup,
  groupByMonth,
  inLens,
  invoiceSourceDocuments,
  ledgerClickAction,
  linkedEvidenceDocuments,
  ledgerTableMarkup,
  markSelectedLedgerRow,
  pendingInvoiceEntry,
  readBookkeepingRoute,
  resolveAccountName,
  suggestionLoader,
  vocabulary,
} from "./bookkeeping-ledger.js";
import { invoicePath } from "./invoice-record.js";
import { createScrollMemory, mountInvoiceList, rememberInvoiceOrigin, takeInvoiceNotice } from "./invoices.js";
import { createBookkeepingTransactionModal } from "./bookkeeping-transaction-modal.js";
import { importStatementWithReview, confirmStatementReplacement } from "./bookkeeping-statement-import.js";
import { loadStatementLinkIndex, reconciliationPeriodsFor, statementLinkPeriods } from "./bookkeeping-statement.js";
import { openBookkeepingDialog } from "./bookkeeping-dialogs.js";
import {
  createBookkeepingFinance,
  monthlyLedgerEntries,
  ownerWithdrawalsMarkup,
} from "./bookkeeping-vat.js";
import { saveWithdrawalDestination } from "./bookkeeping-withdrawals.js";
import { createBookkeepingReview, mountBookkeepingReviewActions, reviewBarMarkup } from "./bookkeeping-review.js";
import { createOpenInvoices } from "./bookkeeping-unpaid-invoices.js";
import { html } from "./shared.js";
import {
  FIELD_LABELS,
  formatAmount,
  latestActivityMonth,
  MONEY_PATTERN,
  monthLabel,
  monthOf,
  isReportExempt,
  yearsOf,
} from "./bookkeeping-format.js";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Z]{3}$/;
// Detail fields whose empty value clears the stored one (sent as null).
const NULLABLE = new Set(["paidDate", "amountEur", "vatAmount", "vatCurrency", "quantity"]);

export function createBookkeepingSurface(context) {
  const {
    documentList,
    escapeHtml,
    humanizeOptionLabel,
    request,
    setRouteTitle,
    todayIsoDate,
    workApiUrl,
  } = context;
  const locationRef = context.locationRef || globalThis.location;
  const historyRef = context.historyRef || globalThis.history;

  async function renderBookkeepingSurface() {
    documentList.replaceChildren();
    const surface = document.createElement("section");
    surface.className = "bookkeeping-surface dk-fill";
    surface.innerHTML = bookkeepingSurfaceMarkup();
    documentList.append(surface);
    setRouteTitle("Bookkeeping");

    let entries = [],
      invoiceDrafts = [],
      bankOnlyEntries = [],
      documents = [],
      links = [],
      accounts = [],
      reports = [],
      statementLinks = new Map();
    const initialRoute = readBookkeepingRoute(locationRef?.search || "");
    // The lens is a month ("YYYY-MM"), a year, or "all". Without one in the
    // URL it opens on the latest month that has transactions.
    let lens = initialRoute.lens;
    let selectedId = initialRoute.tx || "";
    // Secondary views (files, package/VAT, invoices, tuition) ride ?view= on
    // the ledger path; inventory is a separate surface at /inventory.
    let view = initialRoute.view;
    let defaultLens = "", invoiceList = null;
    const reconciliationCache = new Map();
    let reconciliationGeneration = 0;
    // Nothing paints over the loading state until the ledger's own reads are
    // in: reads that start with them (the lens' summary and statement lines)
    // may answer first and must not draw an empty month.
    let ledgerLoaded = false;
    let markEntriesLoaded;
    const entriesLoaded = new Promise((resolve) => { markEntriesLoaded = resolve; });
    const loadTuition = createTuitionLoader(surface.querySelector("[data-tuition]"), context);
    let vocab = {};
    const suggestions = suggestionLoader({ load: (id) => api(`/transactions/${encodeURIComponent(id)}/suggestions`) });

    const ledger = surface.querySelector(".bookkeeping-ledger"),
      transactionDialog = surface.querySelector("#bookkeeping-transaction-dialog"),
      entryDialog = surface.querySelector(".bookkeeping-entry-dialog"),
      form = entryDialog.querySelector("form"),
      status = surface.querySelector("[data-bookkeeping-status]");
    const api = (path, options = {}) =>
      request(workApiUrl(`/api/bookkeeping${path}`), {
        headers: {
          "content-type": "application/json",
          ...(options.headers || {}),
        },
        ...options,
      });
    const { viewDocument, viewBankStatement } = createBookkeepingEvidence({ api, request, workApiUrl });
    const financeSummary = createBookkeepingFinance({
      loadYear: (year) => request(workApiUrl(`/api/finance/summary?year=${encodeURIComponent(year)}`)),
      getLens: () => lens,
      getEntries: () => entries,
      getTodayIsoDate: todayIsoDate,
      refresh: () => {
        if (!ledgerLoaded) return;
        renderLedger();
        if (view === "package") renderPackageReview();
      },
    });
    // Which rows are pending review and which expenses have no category:
    // the server's answer for the months on screen.
    const review = createBookkeepingReview({
      request, workApiUrl, getLens: () => lens, getEarlierPeriods: () => openInvoices.periods(),
      onChange: () => {
        if (!ledgerLoaded) return;
        renderLedger();
        if (view === "package") renderPackageReview();
        if (selectedId && transactionDialog.open) {
          const entry = entries.find((candidate) => candidate.id === selectedId);
          if (entry) transactionModal.render(entry);
        }
      },
    });
    const isReportExemptEntry = (entry) => isReportExempt(entry) || financeSummary.hasMandatoryEntry(entry.id);
    let setupAccountsReady = false;
    // Clear transient confirmations after six seconds.
    let statusTimer = null;
    if (typeof MutationObserver === "function")
      new MutationObserver(() => {
        clearTimeout(statusTimer);
        if (status.textContent) statusTimer = setTimeout(() => { status.textContent = ""; }, 6000);
      }).observe(status, { childList: true, characterData: true, subtree: true });
    async function safeAction(action, fallback) {
      try {
        await action();
      } catch (error) {
        status.textContent = `${fallback}: ${error.message}`;
      }
    }

    const router = createBookkeepingRouter({
      locationRef,
      historyRef,
      getRoute: () => ({ lens, defaultLens, tx: selectedId, view }),
      setRoute: (route) => {
        const previousLens = lens;
        lens = route.lens || defaultLens || lens;
        view = route.view;
        selectedId = route.tx;
        if (lens !== previousLens) {
          bankOnlyEntries = [];
          delete ledger.dataset.reviewFocus;
          void refreshBankOnlyRows();
          void loadStatementLinks();
          void review.refresh();
          void openInvoices.refresh();
        }
      },
      render: () => {
        navigation.refresh();
        renderView();
        renderLedger();
      },
      findEntry: (id) => entries.find((entry) => entry.id === id) || null,
      openEntry: (entry) => {
        markSelectedLedgerRow(ledger, selectedId);
        transactionModal.render(entry);
      },
      closeEntry: () => {
        selectedId = "";
        markSelectedLedgerRow(ledger, selectedId);
        if (transactionDialog.open) transactionDialog.close();
      },
      isLive: () => surface.isConnected,
    });
    const syncUrl = router.sync;

    const hasEvidence = (id) =>
      bankOnlyEntries.some((entry) => entry.id === id)
      || links.some((l) => l.transactionId === id && l.coverageType === "evidence")
      || invoiceSourceDocuments(entries.find((candidate) => candidate.id === id)).length > 0;
    const hasInvoice = (id) => {
      const entry = entries.find((candidate) => candidate.id === id);
      const linked = linkedEvidenceDocuments(entry, links, documents);
      return linked;
    };
    const allocationDocument = (entry, allocation) =>
      linkedEvidenceDocuments(entry, links, documents)
        .find((document) => String(document.id) === String(allocation.documentId)) || null;
    const lensEntries = () => entries.filter((e) => inLens(e, lens));
    const activePendingDraftEntries = () => {
      const postedInvoiceIds = new Set(entries.map((e) => String(e.invoiceId || "")).filter(Boolean));
      return invoiceDrafts
        .filter((draft) => draft.status === "pending" && !postedInvoiceIds.has(String(draft.id || "")))
        .map(pendingInvoiceEntry)
        .filter(Boolean);
    };
    const ledgerEntriesForLens = () => [
      ...lensEntries(),
      ...activePendingDraftEntries().filter((entry) => inLens(entry, lens)),
      ...bankOnlyEntries.filter((entry) => inLens(entry, lens)),
    ];
    let statementLinkLoad = 0;
    async function loadStatementLinks() {
      const mine = ++statementLinkLoad;
      try {
        const next = await loadStatementLinkIndex(statementLinkPeriods(lens, entries), { request, workApiUrl });
        await entriesLoaded;
        if (mine !== statementLinkLoad) return;
        statementLinks = next;
      } catch {
        if (mine !== statementLinkLoad) return;
        statementLinks = new Map();
      }
      renderLedger();
    }
    function setLens(month) {
      lens = month;
      bankOnlyEntries = [];
      delete ledger.dataset.reviewFocus;
      renderAll();
      void refreshBankOnlyRows();
      void loadStatementLinks();
      void review.refresh();
      void openInvoices.refresh();
    }
    function renderAll() {
      navigation.refresh();
      renderView();
      renderLedger();
      void financeSummary.ensure();
      if (view === "package") renderPackageReview();
      syncUrl();
    }
    function renderView() {
      surface.dataset.bkView = view || "transactions";
      surface.querySelector("[data-bk-main]").hidden = Boolean(view);
      surface.querySelector("[data-bk-actions]").hidden = Boolean(view);
      surface.classList.toggle("dk-fill", !view);
      surface.querySelectorAll("[data-secondary]").forEach((section) => {
        section.hidden = section.dataset.secondary !== view;
      });
      if (view === "tuition") loadTuition();
      // One mount per surface lifetime; the list reads itself when it mounts.
      if (view === "invoices" && !invoiceList) {
        invoiceList = mountInvoiceList(surface.querySelector("[data-invoice-review]"), context, {
          onInvoicesChanged: (items) => {
            applyInvoiceItems(items);
            renderLedger();
          },
        }).catch((error) => {
          status.textContent = `Could not load forwarded invoices: ${error.message}`;
        });
      }
    }
    const ledgerScroll = createScrollMemory(ledger, historyRef);
    // One forwarded invoice is a page of its own (/bookkeeping/invoices/<id>).
    // Opened from the ledger it returns here: the address keeps the month,
    // and this history entry keeps how far the ledger was scrolled.
    function openInvoice(invoiceId, { replace = false } = {}) {
      if (!invoiceId) return;
      if (!replace) {
        rememberInvoiceOrigin({ label: "Bookkeeping", href: `${locationRef.pathname}${locationRef.search}` });
        ledgerScroll.keep();
      }
      context.navigateCanonicalWorkspace?.(invoicePath(invoiceId), {}, replace ? { history: "replace" } : {});
    }
    function renderLedger() {
      if (!ledgerLoaded) return;
      // The Type and Category values the rows' inline selects offer.
      vocab = Object.fromEntries(CLASSIFICATION_FIELDS.map(({ field }) =>
        [field, vocabulary([...entries, ...bankOnlyEntries], field)]));
      // An invoice recorded as not paid in its month is not one of the
      // month's transactions: it is listed in its own section under the page.
      const sourceRows = openInvoices.tableRows(ledgerEntriesForLens());
      const unpaidSection = openInvoices.markup();
      const financeEntriesById = financeSummary.entryMap();
      const scoped = monthlyLedgerEntries(sourceRows, lens, financeEntriesById);
      const ledgerOptions = {
        hasEvidence,
        hasInvoice,
        getAllocationDocument: allocationDocument,
        vocab,
        selectedId,
        financeEntriesById,
        statementLinks,
        reviewOf: review.rowOf,
        e: escapeHtml,
      };
      // A month that cannot be exported yet says so above its rows.
      const reviewBar = reviewBarMarkup(review.stateFor(lens), escapeHtml);
      const ownerSection = ownerWithdrawalsMarkup(sourceRows, lens, { ...ledgerOptions, monthView: reconciliationCache.get(lens) });
      if (!scoped.length) {
        const latest = [...entries].map((e) => String(e.transactionDate || "")).sort().pop();
        ledger.innerHTML = reviewBar + emptyLedgerMarkup({
          lensTitle: lens === "all" ? "any period" : /^\d{4}$/.test(lens) ? lens : monthLabel(lens),
          latest,
          e: escapeHtml,
        }) + financeSummary.markup(escapeHtml, ownerSection) + unpaidSection;
        return;
      }
      ledger.innerHTML = reviewBar + ledgerTableMarkup({
        groups: groupByMonth(scoped),
        ...ledgerOptions,
        // The period navigator already names a single month at the top of
        // the page; only a year or "all records" needs in-table month heads.
        hideGroupHead: /^\d{4}-\d{2}$/.test(lens),
      }) + financeSummary.markup(escapeHtml, ownerSection) + unpaidSection;
    }
    const reconciliationPeriods = () => reconciliationPeriodsFor(lens, {
      entries, documents, today: String(todayIsoDate?.() || new Date().toISOString()),
    });
    async function refreshBankOnlyRows() {
      const requestedLens = lens;
      const generation = ++reconciliationGeneration;
      try {
        const views = await Promise.all(reconciliationPeriods().map(async (period) => {
          if (reconciliationCache.has(period)) return reconciliationCache.get(period);
          const view = await request(workApiUrl(`/api/reconcile/months/${encodeURIComponent(period)}`));
          if (generation === reconciliationGeneration) reconciliationCache.set(period, view);
          return view;
        }));
        await entriesLoaded;
        if (generation !== reconciliationGeneration || requestedLens !== lens) return;
        bankOnlyEntries = bankOnlyEntriesFromMonthViews(views, entries);
        renderLedger();
      } catch {
        if (generation !== reconciliationGeneration || requestedLens !== lens) return;
        bankOnlyEntries = [];
        renderLedger();
        status.textContent = "Bank statement lines are temporarily unavailable.";
      }
    }
    function refreshReconciliation() {
      reconciliationCache.clear();
      void refreshBankOnlyRows();
      void loadStatementLinks();
      void review.refresh();
      void openInvoices.refresh();
    }
    // Invoices recorded as not paid in their month: out of the table, listed
    // once under the month being worked on until they are paid.
    const openInvoices = createOpenInvoices({
      ledger, request, workApiUrl, cache: reconciliationCache, getLens: () => lens,
      getDrafts: () => activePendingDraftEntries(), reviewOf: review.rowOf, render: renderLedger, e: escapeHtml,
      getWorkingMonth: () => String(todayIsoDate?.() || new Date().toISOString()).slice(0, 7),
    });
    function selectedEntry() {
      return entries.find((entry) => entry.id === selectedId) || null;
    }
    function openTransaction(id, { push = true } = {}) {
      if (!id) return;
      if (id === selectedId && transactionDialog.open) return;
      // A draft row id opens its invoice draft for review instead of the
      // transaction dialog; bank-only rows have no line item to open.
      if (String(id).startsWith("invoice-draft:")) {
        openInvoice(String(id).slice("invoice-draft:".length), { replace: !push });
        return;
      }
      const entry = entries.find((e) => e.id === id);
      if (!entry) return;
      selectedId = id;
      markSelectedLedgerRow(ledger, selectedId);
      syncUrl({ push });
      transactionModal.render(entry);
    }
    function replaceEntry(saved) {
      entries = entries.some((e) => e.id === saved.id)
        ? entries.map((e) => (e.id === saved.id ? saved : e))
        : [saved, ...entries];
      financeSummary.invalidate();
      void financeSummary.ensure();
    }

    // One field saved on its own; the API merges it into the stored record.
    async function saveField(id, name, rawValue) {
      let value = typeof rawValue === "string" ? rawValue.trim() : rawValue;
      if (["currency", "vatCurrency"].includes(name)) value = String(value).toUpperCase();
      if (name === "entryType") value = String(value).toLowerCase();
      if (value === "" && NULLABLE.has(name)) value = null;
      if (name === "quantity" && value !== null) value = Number(value);
      const problem =
        ["amount", "amountEur", "vatAmount"].includes(name) && value !== null && !MONEY_PATTERN.test(String(value))
          ? "Use a positive number like 184.30. Direction sets the sign."
          : ["transactionDate", "paidDate"].includes(name) && value !== null && !DATE.test(String(value))
            ? "Use a full date."
            : ["currency", "vatCurrency"].includes(name) && value !== null && !CURRENCY.test(String(value))
              ? "Use a three-letter currency code."
              : name === "quantity" && value !== null && !(Number.isSafeInteger(value) && value >= 0)
                ? "Use a whole number."
                : ["transactionDate", "counterparty", "description", "amount", "currency"].includes(name) && !value
                  ? `${FIELD_LABELS[name] || name} is required.`
                  : "";
      if (problem) return { error: problem };
      const before = entries.find((entry) => entry.id === id);
      if (before && (before[name] ?? null) === value) return { unchanged: true };
      try {
        // Type and Category have their own route: it also takes a payment a
        // sponsor deal holds, which every other change is refused on.
        const classification = CLASSIFICATION_FIELDS.some(({ field }) => field === name);
        const saved = await api(`/transactions/${id}${classification ? "/classification" : ""}`, {
          method: "PUT",
          body: JSON.stringify({ [name]: value }),
        });
        replaceEntry(saved);
        void review.refresh();
        return { saved };
      } catch (error) {
        const rejected = error?.payload?.fields;
        return {
          error: Array.isArray(rejected) && rejected.length
            ? `Rejected: ${rejected.map((f) => FIELD_LABELS[f] || f).join(", ")}.`
            : `Not saved: ${error.message}`,
        };
      }
    }

    // ---- evidence ------------------------------------------------------------
    async function uploadPdf({ file, documentType, transactionId, accountId, statementMonth }) {
      const bytes = await file.arrayBuffer(),
        sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
          .map((value) => value.toString(16).padStart(2, "0"))
          .join(""),
        ownership = { idempotencyKey: crypto.randomUUID() };
      const prepared = await api("/documents/prepare", {
        method: "POST",
        body: JSON.stringify({
          sha256,
          byteSize: file.size,
          documentType,
          originalFilename: file.name,
          ...ownership,
          sourceRef: `portal-${sha256.slice(0, 24)}`,
          accountId,
          statementMonth,
        }),
      });
      let completed = prepared;
      if (prepared.outcome !== "existing") {
        const uploaded = await fetch(prepared.uploadUrl, {
          method: "PUT",
          headers: prepared.uploadHeaders || { "content-type": "application/pdf" },
          body: file,
        });
        if (!uploaded.ok) throw new Error("Upload failed");
        completed = await api(`/documents/${prepared.document.id}/complete`, {
          method: "POST",
          body: JSON.stringify(ownership),
        });
      }
      if (documentType === "bank-statement") {
        const imported = await importStatementWithReview(completed.document.id, { period: statementMonth, request, workApiUrl,
          confirmReplacement: (preview) => confirmStatementReplacement(preview, { document, openDialog: openBookkeepingDialog }) });
        if (!imported.committed) return "statement-kept";
      }
      if (transactionId)
        await api("/links", {
          method: "POST",
          body: JSON.stringify({
            documentId: completed.document.id,
            transactionId,
            coverageType: "evidence",
          }),
        });
      return prepared.outcome;
    }
    // ---- secondary views --------------------------------------------------
    function documentMonth(d) {
      if (/^\d{4}-\d{2}$/.test(String(d.statementMonth || "")))
        return d.statementMonth;
      const linked = links.find((l) => l.documentId === d.id);
      const transaction = linked && entries.find((e) => e.id === linked.transactionId);
      return transaction ? monthOf(transaction) : "";
    }
    function renderDocuments() {
      const unmatched = documents.filter((d) => !links.some((l) => l.documentId === d.id)).length;
      surface.querySelector("[data-files-meta]").textContent = unmatched ? `${unmatched} unmatched` : "";
      const groups = new Map();
      documents.forEach((d) => {
        const month = documentMonth(d);
        (groups.get(month) ?? groups.set(month, []).get(month)).push(d);
      });
      const ordered = [...groups.keys()].sort((a, b) =>
        a === "" ? 1 : b === "" ? -1 : b.localeCompare(a),
      );
      const documentsHost = surface.querySelector(".bookkeeping-documents");
      if (!documents.length) {
        documentsHost.innerHTML = html`<div class="dk-empty dk-empty--compact">
            <p class="dk-empty__title">No private documents uploaded</p>
          </div>`;
        return;
      }
      documentsHost.innerHTML =
        documentGroupsMarkup({
          groups: ordered.map((month) => ({
            month: month ? monthLabel(month) : "",
            docs: groups.get(month).map((d) => ({
              ...d,
              links: links
                .filter((l) => l.documentId === d.id)
                .map((l) => ({
                  ...l,
                  transaction: entries.find((e) => e.id === l.transactionId),
                })),
            })),
          })),
          e: escapeHtml,
          humanizeOptionLabel,
        });
    }
    const { renderPackageReview, renderVat } = createBookkeepingReports({
      api,
      escapeHtml,
      getAccounts: () => accounts,
      getDocuments: () => documents,
      getLens: () => lens,
      getLinks: () => links,
      getReports: () => reports,
      getReviewState: () => review.stateFor(lens),
      isReportExemptEntry,
      lensEntries,
      safeAction,
      surface,
    });
    const readEvidence = () => Promise.all([api("/documents"), api("/links"), api("/accounts"), api("/reports")]);
    // Everything a lens shows beyond the ledger rows: the year's finance
    // summary, the statement lines without a ledger row, the statement links
    // and the months' review state.
    const loadLensReads = () => Promise.allSettled([financeSummary.ensure(), refreshBankOnlyRows(), loadStatementLinks(), review.refresh()]);
    function applyEvidence([docResult, linkResult, accountResult, reportResult]) {
      documents = docResult.items || [];
      links = linkResult.items || [];
      suggestions.clear();
      accounts = accountResult.items || [];
      reports = reportResult.items || [];
      const setupButton = surface.querySelector("[data-setup-accounts]");
      setupButton.disabled = !setupAccountsReady || accounts.length > 0;
      if (accounts.length)
        setupButton.textContent = "Business accounts ready";
      surface.querySelector("[data-account]").innerHTML =
        accountOptionsMarkup(accounts, escapeHtml);
      renderDocuments();
    }
    // After a change to the evidence: the summary and the reconciliation were
    // computed from the old evidence, so they are read again with it.
    async function refreshEvidence() {
      applyEvidence(await readEvidence());
      financeSummary.invalidate();
      renderLedger();
      void financeSummary.ensure();
      if (selectedId && transactionDialog.open) {
        const entry = entries.find((e) => e.id === selectedId);
        if (entry) transactionModal.render(entry);
      }
      if (view === "package") renderPackageReview();
      refreshReconciliation();
    }
    function applyInvoiceItems(items) {
      invoiceDrafts = (Array.isArray(items) ? items : []).filter((item) => item.status === "pending");
      surface.querySelector("[data-invoices-meta]").textContent = invoiceDrafts.length ? `${invoiceDrafts.length} to review` : "";
    }

    const transactionModal = createBookkeepingTransactionModal({
      dialog: transactionDialog,
      request,
      workApiUrl,
      api,
      escapeHtml,
      formatAmount,
      humanize: humanizeOptionLabel,
      suggestions,
      getAccountName: (entry) => resolveAccountName(entry, statementLinks),
      getSelectedId: () => selectedId,
      getEntry: (id) => entries.find((entry) => entry.id === id) || null,
      getFinanceEntry: (id) => financeSummary.entryMap().get(id) || null,
      getAttached: hasInvoice,
      openDocument: (id) => viewDocument(id),
      refreshEvidence,
      onStatementLinked: refreshReconciliation,
      saveField,
      onTransactionUpdated: () => renderLedger(),
      getReview: (id) => review.rowOf(id),
      markReviewed: (id) => reviewActions.markReviewed([id]),
      unmarkReviewed: (id) => reviewActions.unmarkReviewed(id),
      safeAction,
      setStatus: (text) => {
        status.textContent = text;
      },
      onClose: () => {
        selectedId = "";
        ledger.querySelector('[aria-selected="true"]')?.removeAttribute("aria-selected");
        if (!router.returnToPrevious()) syncUrl();
      },
    });

    const navigation = mountBookkeepingNavigation({
      surface, status, setLens, lensEntries, todayIsoDate,
      prepareExemptions: () => financeSummary.ensure(),
      loadAccountantReport: (reportPeriod, format) => api(`/reports/accountant?period=${encodeURIComponent(reportPeriod)}&format=${encodeURIComponent(format)}`),
      getEntries: () => entries, getLens: () => lens,
      getReviewState: () => review.stateFor(lens), refreshReview: review.refresh,
      refuseExport: (message) => reviewActions.refuseExport(message),
    });
    const reviewActions = mountBookkeepingReviewActions({
      surface, ledger, status, review, getLens: () => lens, escapeHtml, safeAction,
      // The rows live in the transaction list: a secondary view steps back to it.
      showLedger: () => {
        if (!view) return;
        view = "";
        renderView();
        syncUrl({ push: true });
      },
    });

    // ---- wiring --------------------------------------------------------------
    ledger.addEventListener("click", (event) => {
      if (event.target.closest("[data-mark-reviewed], [data-review-mark-all], [data-review-show]")) return;
      const action = ledgerClickAction(event.target);
      if (!action) return;
      if (action.action === "statement") {
        event.preventDefault();
        safeAction(() => viewBankStatement(action.id), "Could not open the statement");
        return;
      }
      if (action.action === "document") {
        event.preventDefault();
        safeAction(() => viewDocument(action.id), "Could not open the file");
        return;
      }
      // Every line item opens in place: a posted transaction opens its
      // detail dialog, a pending draft opens that draft for review.
      event.preventDefault();
      if (action.action === "invoice") openInvoice(action.id);
      else openTransaction(action.id);
    });
    ledger.addEventListener("change", (event) => {
      const to = event.target.closest("[data-withdrawal-destination]");
      if (to) return void safeAction(() => saveWithdrawalDestination(to, { request, workApiUrl, status, done: refreshReconciliation }), "Could not save");
      const select = event.target.closest("[data-inline-field]");
      if (!select) return;
      const { id, inlineField } = select.dataset;
      select.disabled = true;
      safeAction(async () => {
        const result = await saveField(id, inlineField, select.value);
        select.disabled = false;
        if (result.error) {
          status.textContent = result.error;
          return;
        }
        const entry = entries.find((e) => e.id === id);
        status.textContent = `Saved ${entry.counterparty}.`;
      }, "Could not save");
    });

    const more = surface.querySelector("[data-more]");
    more.addEventListener("click", (event) => {
      if (event.target.closest(".dk-menu__item")) more.open = false;
    });
    surface.addEventListener("click", (event) => {
      if (more.open && !more.contains(event.target)) more.open = false;
      const link = event.target.closest("[data-view-link]");
      if (!link) return;
      // The section's ← button returns the way browser Back does.
      const returned = link.dataset.viewLink === "" && router.returnToPrevious();
      view = link.dataset.viewLink || "";
      renderView();
      if (view === "package") {
        renderPackageReview();
        renderVat();
      }
      if (!returned) syncUrl({ push: true });
    });

    surface
      .querySelector("[data-bookkeeping-add]")
      .addEventListener("click", () => {
        form.reset();
        form.elements.currency.value = "EUR";
        form.elements.entryType.value = "expense";
        if (/^\d{4}-\d{2}$/.test(lens)) form.elements.transactionDate.value = `${lens}-01`;
        surface.querySelector(".bookkeeping-eur-only").hidden = true;
        openBookkeepingDialog(entryDialog);
      });
    form.addEventListener("input", (event) => {
      const field = event.target;
      field.removeAttribute("aria-invalid");
      field.closest?.("label")?.querySelector(".field-error")?.remove();
      surface.querySelector("[data-form-error]").textContent = "";
      if (field.name === "currency")
        surface.querySelector(".bookkeeping-eur-only").hidden =
          field.value.trim().toUpperCase() === "EUR";
    });
    surface.querySelector("[data-save]").addEventListener("click", (event) => {
      event.preventDefault();
      safeAction(async () => {
        form.querySelectorAll(".field-error").forEach((note) => note.remove());
        form.querySelectorAll("[aria-invalid]").forEach((field) => field.removeAttribute("aria-invalid"));
        surface.querySelector("[data-form-error]").textContent = "";
        const showFieldErrors = (errors) => {
          let firstField = null;
          errors.forEach(({ name, message }) => {
            const field = form.elements[name];
            if (!field) return;
            field.setAttribute("aria-invalid", "true");
            const label = field.closest?.("label");
            if (label) {
              let note = label.querySelector(".field-error");
              if (!note) {
                note = document.createElement("small");
                note.className = "field-error";
                label.append(note);
              }
              note.textContent = message;
            }
            if (!firstField) {
              firstField = field;
              surface.querySelector("[data-form-error]").textContent = message;
            }
          });
          firstField?.focus();
        };
        const data = Object.fromEntries(
          [...new FormData(form)]
            .map(([key, value]) => [key, String(value).trim()])
            .filter(([, v]) => v !== ""),
        );
        const errors = ["transactionDate", "counterparty", "description", "amount", "currency"]
          .filter((name) => !data[name])
          .map((name) => ({ name, message: `${FIELD_LABELS[name]} is required.` }));
        for (const name of ["amount", "amountEur"])
          if (data[name] !== undefined && !MONEY_PATTERN.test(data[name]))
            errors.push({
              name,
              message: `${FIELD_LABELS[name] || "EUR value"} must be a positive number with no sign or currency symbol. Direction sets the sign.`,
            });
        if (errors.length) {
          showFieldErrors(errors);
          return;
        }
        data.currency = data.currency.toUpperCase();
        if (data.currency === "EUR") delete data.amountEur;
        let saved;
        try {
          saved = await api("/transactions", { method: "POST", body: JSON.stringify(data) });
        } catch (error) {
          const rejected = error?.payload?.fields;
          if (Array.isArray(rejected) && rejected.length) {
            showFieldErrors(
              rejected.map((name) => ({
                name,
                message: `${FIELD_LABELS[name] || name} was rejected. Fix this field and save again.`,
              })),
            );
            return;
          }
          throw error;
        }
        entryDialog.close();
        replaceEntry(saved);
        const month = monthOf(saved);
        if (month && lens !== "all" && !inLens(saved, lens)) lens = month;
        selectedId = saved.id;
        renderAll();
        void review.refresh();
        status.textContent = "Transaction added.";
        transactionModal.render(saved);
      }, "Could not add the transaction");
    });

    surface
      .querySelector("[data-setup-accounts]")
      .addEventListener("click", () =>
        safeAction(async () => {
          const result = await api("/accounts/setup", { method: "POST" });
          status.textContent = `${result.accounts.length} business accounts ready.`;
          await refreshEvidence();
        }, "Could not set up accounts"),
      );
    surface
      .querySelector("[data-document-type]")
      .addEventListener("change", (event) => {
        const statement = ["bank-statement", "private-account-statement"].includes(
          event.target.value,
        );
        surface
          .querySelectorAll(".bookkeeping-statement-only")
          .forEach((label) => {
            label.hidden = !statement;
          });
      });
    surface.querySelector("[data-upload]").addEventListener("click", () =>
      safeAction(async () => {
        const file = surface.querySelector("[data-pdf]").files[0];
        if (!file) {
          status.textContent = "Choose a PDF first.";
          return;
        }
        const documentType = surface.querySelector("[data-document-type]").value;
        const statement = ["bank-statement", "private-account-statement"].includes(documentType);
        const outcome = await uploadPdf({
          file,
          documentType,
          accountId: statement ? surface.querySelector("[data-account]").value || undefined : undefined,
          statementMonth: statement
            ? surface.querySelector("[data-statement-month]").value ||
              (/^\d{4}-\d{2}$/.test(lens) ? lens : undefined)
            : undefined,
        });
        status.textContent =
          outcome === "statement-kept"
            ? "Existing statement kept. Uploaded PDF retained in source history."
            : outcome === "existing"
              ? "Matching PDF already verified."
              : "PDF uploaded and verified.";
        await refreshEvidence();
      }, "Could not upload PDF"),
    );
    surface
      .querySelector(".bookkeeping-documents")
      .addEventListener("click", (event) =>
        safeAction(async () => {
          const download =
              event.target.closest("[data-download]")?.dataset.download,
            unlink = event.target.closest("[data-unlink]")?.dataset.unlink;
          if (download) {
            const result = await api(`/documents/${download}/download`);
            openPrivateDownload(result.downloadUrl);
          }
          if (unlink) {
            await api(`/links/${unlink}`, { method: "DELETE" });
            await refreshEvidence();
          }
        }, "Could not update document"),
      );
    surface.querySelector("[data-report]").addEventListener("click", () =>
      safeAction(async () => {
        const month = surface.querySelector("[data-report-month]").value;
        if (!month) {
          status.textContent = "Pick the month with the navigator above.";
          return;
        }
        const privateDocumentIds = [
          ...surface.querySelectorAll(
            "[data-private-statements] input:checked",
          ),
        ].map((input) => input.value);
        const snapshot = await api("/reports/snapshot", {
          method: "POST",
          body: JSON.stringify({ month, privateDocumentIds }),
        });
        await refreshEvidence();
        const excluded =
          snapshot.report?.reconciliation?.excludedTransactionCount;
        status.textContent = [
          snapshot.warnings?.missingEvidence
            ? `Package created with ${snapshot.warnings.missingEvidence} missing-receipt warning(s).`
            : "Package created.",
          excluded
            ? `${excluded} tax/health-insurance ${excluded === 1 ? "entry" : "entries"} kept out.`
            : "",
        ]
          .filter(Boolean)
          .join(" ");
      }, "Could not create monthly package"),
    );
    surface
      .querySelector("[data-package-review]")
      .addEventListener("click", (event) => {
        const reportId = event.target.closest("[data-download-archive]")
          ?.dataset.downloadArchive;
        if (!reportId) return;
        safeAction(async () => {
          const archive = await api(`/reports/${reportId}/archive`, {
            method: "POST",
          });
          openPrivateDownload(archive.downloadUrl);
        }, "Could not download the package");
      });
    surface
      .querySelector("[data-vat-year]")
      .addEventListener("change", renderVat);
    setupAccountsReady = true;
    if (view === "tuition") renderView();
    try {
      // One wave: the ledger, its evidence and, when the address names the
      // period, what that period shows. Only a period that has to be worked
      // out from the transactions (no month in the address, or a linked line
      // item in another month) waits for them.
      const ledgerReads = Promise.allSettled([api("/transactions"), api("/invoices")]);
      const evidenceReads = readEvidence();
      evidenceReads.catch(() => {});
      const addressedLens = /^\d{4}(-\d{2})?$/.test(lens) ? lens : "";
      const addressedLensReads = addressedLens ? loadLensReads() : null;
      const [transactions, invoices] = await ledgerReads;
      if (transactions.status === "rejected") { markEntriesLoaded(); throw transactions.reason; }
      entries = transactions.value.items || [];
      if (invoices.status === "fulfilled") applyInvoiceItems(invoices.value.items || []);
      else status.textContent = "Could not load forwarded invoices. Reopen Bookkeeping to retry.";
      defaultLens = latestActivityMonth(
        [...entries, ...activePendingDraftEntries()],
        String(todayIsoDate?.() || new Date().toISOString()).slice(0, 7),
      );
      if (!lens) lens = defaultLens;
      const vatYears = surface.querySelector("[data-vat-year]");
      const years = yearsOf(entries, lens);
      vatYears.insertAdjacentHTML(
        "beforeend",
        years.map((y) => html`<option>${y}</option>`).join(""),
      );
      vatYears.value = years[0] || "";
      // Opening a line item by link: show its month, then open it without
      // pushing (the link itself is the history entry).
      const draftLinked = selectedId && String(selectedId).startsWith("invoice-draft:")
        ? activePendingDraftEntries().find((e) => e.id === selectedId) || null
        : null;
      const linked = selectedEntry() || draftLinked;
      if (linked && !inLens(linked, lens)) lens = monthOf(linked) || lens;
      markEntriesLoaded();
      const evidence = await evidenceReads;
      if (lens === addressedLens) await addressedLensReads;
      ledgerLoaded = true;
      applyEvidence(evidence);
      renderAll();
      // The invoices decide which earlier months the month carries, so those are read once they are in.
      if (lens !== addressedLens) { void refreshBankOnlyRows(); void loadStatementLinks(); void review.refresh(); }
      else if (openInvoices.periods().length) void review.refresh();
      void openInvoices.refresh();
      ledgerScroll.restore();
      const notice = takeInvoiceNotice();
      if (notice) status.textContent = notice;
      if (draftLinked) {
        // A draft has no transaction dialog: its address is the invoice's page.
        const draftId = String(selectedId).slice("invoice-draft:".length);
        selectedId = "";
        openInvoice(draftId, { replace: true });
      } else {
        // A linked transaction the ledger does not have says so in the record's place.
        if (selectedId && !selectedEntry() && !/^(bank-only|invoice-draft):/.test(selectedId)) transactionModal.renderMissing();
        else if (selectedId) openTransaction(selectedId, { push: false });
      }
      if (view === "package") await renderVat();
    } catch (error) {
      ledger.textContent = `Could not load bookkeeping: ${error.message}`;
      surface.querySelector(".bookkeeping-documents").textContent =
        "Could not load private documents.";
      status.textContent = "Retry by reopening Bookkeeping.";
    }
  }

  return { renderBookkeepingSurface };
}
