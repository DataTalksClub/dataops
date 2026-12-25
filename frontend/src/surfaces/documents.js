import { createDocumentRecordDialogs } from "./documents-record-dialog.js";
import {
  DOC_TYPES, LIFECYCLES, docTypeLabel, formatBytes, formatDay, libraryRecordPath, lifecycleLabel, libraryTitle, orderedSigners, signerName,
  signerProgress, signingRecordPath, signingStateBadge, signingTitle,
} from "./documents-record.js";
import { openFromRow } from "../core/record.js";
import { createPageHeader } from "./operations-overview.js";

function el(documentRef, tag, className, text = "") {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function createDocumentsSurface(context) {
  const { documentList, documentRef = document, getActiveWorkspaceRoute, navigateCanonicalWorkspace, request, setRouteTitle, workApiUrl } = context;

  const api = (path, options = {}) =>
    request(workApiUrl(`/api/document-library${path}`), {
      ...options,
      headers: {
        ...(typeof FormData !== "undefined" && options.body instanceof FormData ? {} : { "content-type": "application/json" }),
        ...(options.headers || {}),
      },
    });
  const contractsApi = (path, options = {}) =>
    request(workApiUrl(`/api/contracts${path}`), {
      ...options,
      headers: { "content-type": "application/json", ...(options.headers || {}) },
    });

  let library = [];
  let libraryLoading = false;
  let libraryError = "";
  let libraryLoadedKey = "";
  let libraryFailedKey = "";
  let contracts = [];
  let contractsLoading = false;
  let contractsError = "";
  let contractsLoaded = false;
  let contractsFailed = false;
  let actionError = "";
  let actionNotice = "";
  const surfaceRoot = el(documentRef, "div", "documents-surface");
  const records = createDocumentRecordDialogs({
    api,
    contractsApi,
    documentList,
    documentRef,
    getActiveWorkspaceRoute,
    navigateCanonicalWorkspace,
    openEdit: (item, onSaved) => openLibraryEdit(item, onSaved),
    // A record changed: its list is read again the next time it shows.
    onChanged: (list) => {
      if (list === "signing") contractsLoaded = false;
      else libraryLoadedKey = "";
      renderDocumentsSurface();
    },
  });

  function currentTab() {
    return getActiveWorkspaceRoute()?.path === "/documents/signing" ? "signing" : "library";
  }

  function currentFilters() {
    const params = getActiveWorkspaceRoute()?.params || new URLSearchParams();
    return {
      q: params.get("q") || "",
      dossier: params.get("dossier") || "",
      type: params.get("type") || "",
      lifecycle: params.get("lifecycle") || "",
    };
  }

  function filtersKey(filters) {
    return JSON.stringify(filters);
  }

  function openUrl(url) {
    const origin = documentRef.defaultView?.location?.origin || "https://dataops.local";
    documentRef.defaultView?.open?.(new URL(url, origin).toString(), "_blank", "noopener");
  }

  /**
   * A record's name in its list: a real link to the record's address, so it
   * can be copied or opened in a new tab; a plain click opens the dialog here.
   */
  function recordLink(kind, id, label, href) {
    const link = el(documentRef, "a", "documents-name", label);
    link.href = href;
    link.dataset.recordLink = `${kind}:${id}`;
    link.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button > 0) return;
      event.preventDefault();
      records.open(kind, id, link);
    });
    return link;
  }

  async function loadLibrary() {
    const filters = currentFilters();
    const key = filtersKey(filters);
    if (libraryLoading) return;
    libraryLoading = true;
    libraryError = "";
    renderDocumentsSurface();
    const query = {};
    if (filters.q) query.q = filters.q;
    if (filters.dossier) query.dossier = filters.dossier;
    if (filters.type) query.docType = filters.type;
    if (filters.lifecycle) query.lifecycle = filters.lifecycle;
    try {
      const items = [];
      let cursor;
      do {
        const payload = await api(libraryPath("", { ...query, cursor }));
        if (Array.isArray(payload?.documents?.items)) items.push(...payload.documents.items);
        cursor = payload?.documents?.nextCursor;
      } while (cursor);
      library = items.sort((left, right) => (
        String(right.createdAt || "").localeCompare(String(left.createdAt || ""))
        || String(left.id || "").localeCompare(String(right.id || ""))
      ));
      libraryLoadedKey = key;
      libraryFailedKey = "";
    } catch (caught) {
      libraryError = caught?.message || "The document library is unavailable";
      library = [];
      libraryFailedKey = key;
    } finally {
      libraryLoading = false;
      renderDocumentsSurface();
    }
  }

  function libraryPath(suffix, query = {}) {
    const search = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
      if (value) search.set(name, String(value));
    }
    const extra = search.toString();
    return `${suffix}${extra ? `?${extra}` : ""}`;
  }

  async function loadContracts() {
    if (contractsLoading) return;
    contractsLoading = true;
    contractsError = "";
    renderDocumentsSurface();
    try {
      const payload = await contractsApi("");
      contracts = Array.isArray(payload?.items) ? payload.items : [];
      contractsLoaded = true;
      contractsFailed = false;
    } catch (caught) {
      contractsError = caught?.message || "Signing requests are unavailable";
      contracts = [];
      contractsFailed = true;
    } finally {
      contractsLoading = false;
      renderDocumentsSurface();
    }
  }

  function dial(title, build) {
    const dialog = el(documentRef, "dialog", "dk-dialog documents-dialog");
    const head = el(documentRef, "div", "dk-dialog__head");
    const heading = el(documentRef, "h2", "", title);
    const close = el(documentRef, "button", "dk-icon-button", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    close.addEventListener("click", () => dialog.close());
    head.append(heading, close);
    const body = el(documentRef, "div", "dk-dialog__body dk-stack");
    const foot = el(documentRef, "div", "dk-dialog__foot");
    build(body, foot, dialog);
    dialog.append(head, body, foot);
    documentList.append(dialog);
    dialog.showModal();
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    return dialog;
  }

  function field(labelText, control) {
    const wrap = el(documentRef, "label", "documents-field");
    wrap.append(el(documentRef, "span", "dk-label", labelText), control);
    return wrap;
  }

  function textInput(value = "", placeholder = "") {
    const input = el(documentRef, "input", "dk-input");
    input.type = "text";
    input.value = value;
    if (placeholder) input.placeholder = placeholder;
    return input;
  }

  function selectInput(options, value = "") {
    const select = el(documentRef, "select", "dk-select");
    for (const [optionValue, label] of options) {
      const option = el(documentRef, "option", "", label);
      option.value = optionValue;
      if (optionValue === value) option.selected = true;
      select.append(option);
    }
    return select;
  }

  function callout(message, tone = "danger") {
    const note = el(documentRef, "div", `dk-callout dk-callout--${tone}`, message);
    note.setAttribute("role", tone === "danger" ? "alert" : "status");
    return note;
  }

  function tabsNav(active) {
    const nav = el(documentRef, "nav", "dk-tabs");
    nav.setAttribute("aria-label", "Document views");
    for (const [id, label, href] of [["library", "Library", "/documents"], ["signing", "Signing", "/documents/signing"]]) {
      const tab = el(documentRef, "a", "dk-tab", label);
      tab.href = href;
      if (id === active) tab.setAttribute("aria-current", "page");
      nav.append(tab);
    }
    nav.addEventListener("click", (event) => {
      const link = event.target.closest("[data-documents-tab]");
      if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.button > 0) return;
      event.preventDefault();
      navigateCanonicalWorkspace(link.getAttribute("href"));
    });
    return nav;
  }

  function header(root, tab, primaryLabel, onPrimary) {
    const primary = el(documentRef, "button", "dk-button dk-button--primary", primaryLabel);
    primary.type = "button";
    primary.addEventListener("click", onPrimary);
    root.append(createPageHeader({
      title: "Documents",
      subtitle: tab === "signing"
        ? "Documents signed through the DataOps platform."
        : "Important operations documents, kept in one place.",
      actions: [primary],
      documentRef,
    }));
    root.append(tabsNav(tab));
  }

  function renderLibraryFilters(root) {
    const filters = currentFilters();
    const form = el(documentRef, "form", "documents-toolbar");
    form.setAttribute("aria-label", "Filter the document library");
    const search = textInput(filters.q, "Search title or file…");
    search.setAttribute("aria-label", "Search documents");
    search.name = "q";
    const dossiers = [...new Set(library.map((item) => String(item.dossier || "")).filter(Boolean))].sort();
    if (filters.dossier && !dossiers.includes(filters.dossier)) dossiers.push(filters.dossier);
    const dossier = selectInput([["", "All dossiers"], ...dossiers.map((name) => [name, name])], filters.dossier);
    dossier.setAttribute("aria-label", "Dossier");
    const type = selectInput([["", "All types"], ...DOC_TYPES], filters.type);
    type.setAttribute("aria-label", "Document type");
    const lifecycle = selectInput([["", "All lifecycles"], ...LIFECYCLES], filters.lifecycle);
    lifecycle.setAttribute("aria-label", "Lifecycle");
    const searchButton = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Search");
    searchButton.type = "submit";
    form.append(field("Search", search), field("Dossier", dossier), field("Type", type), field("Lifecycle", lifecycle), searchButton);
    const active = Object.values(filters).some(Boolean);
    if (active) {
      const clear = el(documentRef, "button", "dk-button dk-button--sm", "Clear");
      clear.type = "button";
      clear.addEventListener("click", () => navigateCanonicalWorkspace("/documents", {}));
      form.append(clear);
    }
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      navigateCanonicalWorkspace("/documents", {
        q: search.value.trim(),
        dossier: dossier.value,
        type: type.value,
        lifecycle: lifecycle.value,
      });
    });
    root.append(form);
  }

  function renderLibraryGroups(root) {
    if (libraryLoading) {
      root.append(el(documentRef, "p", "status-text", "Loading documents…"));
      return;
    }
    if (libraryError) {
      root.append(callout(libraryError));
      const retry = el(documentRef, "button", "dk-button dk-button--secondary", "Retry");
      retry.type = "button";
      retry.addEventListener("click", () => { libraryFailedKey = ""; loadLibrary(); });
      root.append(retry);
      return;
    }
    if (library.length === 0) {
      const empty = el(documentRef, "div", "dk-card");
      const inner = el(documentRef, "div", "dk-empty dk-empty--compact");
      const filtered = Object.values(currentFilters()).some(Boolean);
      inner.append(el(documentRef, "p", "dk-empty__title",
        filtered ? "No documents match" : "No important records stored yet"));
      if (!filtered) {
        inner.append(el(documentRef, "p", "dk-muted", "Upload the AZAV dossier and other operations records so they are not lost."));
      }
      empty.append(inner);
      root.append(empty);
      return;
    }
    const order = [];
    const groups = new Map();
    for (const item of library) {
      const dossier = String(item.dossier || "general");
      if (!groups.has(dossier)) {
        groups.set(dossier, []);
        order.push(dossier);
      }
      groups.get(dossier).push(item);
    }
    order.sort();
    for (const dossier of order) {
      const section = el(documentRef, "section", "documents-group");
      section.append(el(documentRef, "h2", "documents-group__title", dossier));
      const card = el(documentRef, "div", "dk-card");
      const table = el(documentRef, "table", "dk-table documents-library-table");
      const head = el(documentRef, "thead");
      const headRow = el(documentRef, "tr");
      for (const [label, hide] of [["Date", ""], ["Name", ""], ["Type", "documents-hide-phone"], ["Lifecycle", ""], ["Size", "documents-hide-phone"], ["File", ""]]) {
        const cell = el(documentRef, "th", hide, label);
        headRow.append(cell);
      }
      head.append(headRow);
      table.append(head);
      const bodyEl = el(documentRef, "tbody");
      for (const item of groups.get(dossier)) {
        const row = el(documentRef, "tr", "row-click");
        row.addEventListener("click", (event) => openFromRow(event, "[data-record-link]"));
        row.append(el(documentRef, "td", "", formatDay(item.createdAt)));
        const nameCell = el(documentRef, "td");
        nameCell.append(recordLink("document", item.id, libraryTitle(item), libraryRecordPath(item.id)));
        row.append(nameCell);
        row.append(el(documentRef, "td", "documents-hide-phone", docTypeLabel(item.docType)));
        row.append(el(documentRef, "td", "", lifecycleLabel(item.lifecycle)));
        row.append(el(documentRef, "td", "documents-hide-phone", formatBytes(item.sizeBytes)));
        const fileCell = el(documentRef, "td");
        const open = el(documentRef, "button", "documents-action", "Open");
        open.type = "button";
        open.addEventListener("click", () => previewLibraryDocument(item));
        const download = el(documentRef, "button", "documents-action", "Download");
        download.type = "button";
        download.addEventListener("click", () => downloadLibraryDocument(item));
        fileCell.append(open, el(documentRef, "span", "dk-muted", " · "), download);
        row.append(fileCell);
        bodyEl.append(row);
      }
      table.append(bodyEl);
      card.append(table);
      section.append(card);
      root.append(section);
    }
  }

  function openLibraryEdit(item, onSaved) {
    const edit = (bodyEl, footEl, dialog) => {
      const title = textInput(String(item.title || ""));
      const dossier = textInput(String(item.dossier || ""), "e.g. azav");
      const type = selectInput(DOC_TYPES, String(item.docType || "other"));
      const lifecycle = selectInput(LIFECYCLES, item.lifecycle);
      const tags = textInput(Array.isArray(item.tags) ? item.tags.join(", ") : "");
      const status = el(documentRef, "p", "dk-muted", "");
      bodyEl.append(field("Title", title), field("Dossier", dossier), field("Type", type), field("Lifecycle", lifecycle), field("Tags (comma separated)", tags), status);
      const save = el(documentRef, "button", "dk-button dk-button--primary dk-button--sm", "Save");
      save.type = "button";
      save.addEventListener("click", async () => {
        if (!title.value.trim()) {
          status.textContent = "Title is required.";
          return;
        }
        status.textContent = "Saving…";
        try {
          const payload = await api(`/${encodeURIComponent(item.id)}`, {
            method: "PATCH",
            body: JSON.stringify({
              title: title.value.trim(),
              dossier: dossier.value.trim(),
              docType: type.value,
              lifecycle: lifecycle.value,
              tags: tags.value.split(",").map((tag) => tag.trim()).filter(Boolean),
            }),
          });
          dialog.close();
          onSaved(payload?.document);
        } catch (caught) { status.textContent = caught?.message || "Save failed"; }
      });
      footEl.append(save);
    };
    dial(`Edit ${item.title || "document"}`, edit);
  }

  async function downloadLibraryDocument(item) {
    try {
      const payload = await api(`/${encodeURIComponent(item.id)}/download`);
      if (payload?.downloadUrl) openUrl(payload.downloadUrl);
    } catch (caught) {
      actionError = caught?.message || "Download failed";
      renderDocumentsSurface();
    }
  }

  async function previewLibraryDocument(item) {
    try {
      const payload = await api(`/${encodeURIComponent(item.id)}/preview`);
      if (payload?.previewUrl) openUrl(payload.previewUrl);
    } catch (caught) {
      actionError = caught?.message || "Preview is unavailable";
      renderDocumentsSurface();
    }
  }

  function openUploadDialog() {
    const build = (bodyEl, footEl, dialog) => {
      const modeRow = el(documentRef, "div", "dk-tabs dk-tabs--sm documents-mode");
      modeRow.setAttribute("role", "radiogroup");
      modeRow.setAttribute("aria-label", "Filing source");
      const modes = [["upload", "Upload file"], ["task", "From task file"], ["contract", "From signed contract"]];
      let mode = "upload";
      const panes = {};
      for (const [id, label] of modes) {
        const option = el(documentRef, "button", "dk-tab", label);
        option.type = "button";
        option.setAttribute("role", "radio");
        option.setAttribute("aria-checked", id === mode ? "true" : "false");
        option.addEventListener("click", () => {
          mode = id;
          for (const [otherId, other] of Object.entries(panes)) other.hidden = otherId !== mode;
          modeRow.querySelectorAll("[role=radio]").forEach((node) => node.setAttribute("aria-checked", node === option ? "true" : "false"));
        });
        modeRow.append(option);
      }
      bodyEl.append(modeRow);
      const status = el(documentRef, "p", "dk-muted", "");
      const fileInput = documentRef.createElement("input");
      fileInput.type = "file";
      const newTitle = textInput("", "Defaults to the file name");
      const newDossier = textInput("", "e.g. azav");
      const newType = selectInput(DOC_TYPES, "other");
      const newLifecycle = selectInput(LIFECYCLES, "long-lived");
      const uploadPane = el(documentRef, "div", "dk-stack");
      uploadPane.append(field("File", fileInput), field("Title", newTitle), field("Dossier", newDossier), field("Type", newType), field("Lifecycle", newLifecycle));
      const taskId = textInput("", "Task the file is attached to");
      const fileId = textInput("", "File id from the task");
      const taskTitle = textInput("", "Library title");
      const taskDossier = textInput("", "e.g. azav");
      const taskLifecycle = selectInput(LIFECYCLES, "task-only");
      const taskPane = el(documentRef, "div", "dk-stack");
      taskPane.hidden = true;
      taskPane.append(
        field("Task id", taskId),
        field("File id", fileId),
        field("Title", taskTitle),
        field("Dossier", taskDossier),
        field("Lifecycle", taskLifecycle),
        el(documentRef, "p", "dk-muted", "The task file stays untouched; a copy is filed in the library."),
      );
      const contractId = textInput("", "Signed contract id");
      const contractLifecycle = selectInput(LIFECYCLES, "long-lived");
      const contractPane = el(documentRef, "div", "dk-stack");
      contractPane.hidden = true;
      contractPane.append(
        field("Contract id", contractId),
        field("Lifecycle", contractLifecycle),
        el(documentRef, "p", "dk-muted", "Files the signed PDF once; retries reuse the same record. The audit trail stays on the contract."),
      );
      panes.upload = uploadPane;
      panes.task = taskPane;
      panes.contract = contractPane;
      bodyEl.append(uploadPane, taskPane, contractPane, status);
      const save = el(documentRef, "button", "dk-button dk-button--primary dk-button--sm", "Save to library");
      save.type = "button";
      save.addEventListener("click", async () => {
        status.textContent = "Saving…";
        try {
          if (mode === "upload") {
            const file = fileInput.files?.[0];
            if (!file) {
              status.textContent = "Choose a file to upload.";
              return;
            }
            const form = new FormData();
            form.append("file", file, file.name);
            if (newTitle.value.trim()) form.append("title", newTitle.value.trim());
            if (newDossier.value.trim()) form.append("dossier", newDossier.value.trim());
            form.append("docType", newType.value);
            form.append("lifecycle", newLifecycle.value);
            await api("", { method: "POST", body: form });
          } else if (mode === "task") {
            if (!taskId.value.trim() || !fileId.value.trim()) {
              status.textContent = "Task id and file id are required.";
              return;
            }
            await api("/file-from-task", {
              method: "POST",
              body: JSON.stringify({
                taskId: taskId.value.trim(),
                fileId: fileId.value.trim(),
                lifecycle: taskLifecycle.value,
                ...(taskTitle.value.trim() ? { title: taskTitle.value.trim() } : {}),
                ...(taskDossier.value.trim() ? { dossier: taskDossier.value.trim() } : {}),
              }),
            });
          } else {
            if (!contractId.value.trim()) {
              status.textContent = "Contract id is required.";
              return;
            }
            await api("/file-from-contract", { method: "POST", body: JSON.stringify({ contractId: contractId.value.trim(), lifecycle: contractLifecycle.value }) });
          }
          dialog.close();
          actionNotice = "Filed in the library.";
          loadLibrary();
        } catch (caught) { status.textContent = caught?.message || "Filing failed"; }
      });
      footEl.append(save);
    };
    dial("Save to library", build);
  }

  function signerSummary(contract) {
    const signers = orderedSigners(contract);
    if (signers.length === 0) return "No signer";
    // The same words the record's Signers register uses, never a delivery code.
    return signers.map((signer) => `${signerName(signer)} · ${signerProgress(signer, contract).text.toLowerCase()}`).join("; ");
  }

  function renderSigning(root) {
    if (contractsLoading) {
      root.append(el(documentRef, "p", "status-text", "Loading signing requests…"));
      return;
    }
    if (contractsError) {
      root.append(callout(contractsError));
      const retry = el(documentRef, "button", "dk-button dk-button--secondary", "Retry");
      retry.type = "button";
      retry.addEventListener("click", () => { contractsFailed = false; loadContracts(); });
      root.append(retry);
      return;
    }
    if (contracts.length === 0) {
      const empty = el(documentRef, "div", "dk-card");
      const inner = el(documentRef, "div", "dk-empty dk-empty--compact");
      inner.append(el(documentRef, "p", "dk-empty__title", "No signing requests yet"));
      inner.append(el(documentRef, "p", "dk-muted", "Send a PDF to one external signer; the signed copy lands here."));
      empty.append(inner);
      root.append(empty);
      return;
    }
    const card = el(documentRef, "div", "dk-card");
    const table = el(documentRef, "table", "dk-table");
    const head = el(documentRef, "thead");
    const headRow = el(documentRef, "tr");
    for (const [label, hide] of [["Document", ""], ["Signer", "documents-hide-phone"], ["Status", ""], ["Updated", "documents-hide-phone"]]) {
      headRow.append(el(documentRef, "th", hide, label));
    }
    head.append(headRow);
    table.append(head);
    const bodyEl = el(documentRef, "tbody");
    const ordered = [...contracts].sort((left, right) => String(right.updatedAt || "").localeCompare(String(left.updatedAt || "")));
    for (const contract of ordered) {
      const row = el(documentRef, "tr", "row-click");
      row.addEventListener("click", (event) => openFromRow(event, "[data-record-link]"));
      const titleCell = el(documentRef, "td");
      titleCell.append(recordLink("request", contract.id, signingTitle(contract), signingRecordPath(contract.id)));
      row.append(titleCell);
      row.append(el(documentRef, "td", "documents-hide-phone", signerSummary(contract)));
      const statusCell = el(documentRef, "td");
      const state = signingStateBadge(contract);
      statusCell.append(el(documentRef, "span", `dk-badge${state.tone ? ` dk-badge--${state.tone}` : ""}`, state.label));
      row.append(statusCell);
      row.append(el(documentRef, "td", "documents-hide-phone", formatDay(contract.updatedAt)));
      bodyEl.append(row);
    }
    table.append(bodyEl);
    card.append(table);
    root.append(card);
  }

  function openSigningRequestDialog() {
    const build = (bodyEl, footEl, dialog) => {
      const fileInput = documentRef.createElement("input");
      fileInput.type = "file";
      fileInput.accept = "application/pdf,.pdf";
      const title = textInput("", "Defaults to the file name");
      const signerEmail = textInput("", "signer@example.org");
      signerEmail.type = "email";
      const signerNameInput = textInput("", "Optional display name");
      const recordId = textInput("", "Optional CRM deal, organization or contact id");
      const status = el(documentRef, "p", "dk-muted", "Dry run first: nothing is created and no email is sent.");
      const preview = el(documentRef, "div", "documents-dryrun");
      bodyEl.append(
        field("Agreement PDF", fileInput),
        field("Title", title),
        field("Signer email", signerEmail),
        field("Signer name", signerNameInput),
        field("Record id", recordId),
        status,
        preview,
      );
      const readFile = () => new Promise((resolve, reject) => {
        const file = fileInput.files?.[0];
        if (!file) reject(new Error("Choose a PDF to sign."));
        else {
          const reader = new documentRef.defaultView.FileReader();
          reader.onload = () => resolve({ file, dataUrl: String(reader.result || "") });
          reader.onerror = () => reject(new Error("Could not read the PDF."));
          reader.readAsDataURL(file);
        }
      });
      const check = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Check");
      check.type = "button";
      const send = el(documentRef, "button", "dk-button dk-button--primary dk-button--sm", "Send");
      send.type = "button";
      send.disabled = true;
      let draft = null;
      const runDryRun = async () => {
        status.textContent = "Checking…";
        preview.replaceChildren();
        send.disabled = true;
        draft = null;
        try {
          const { file, dataUrl } = await readFile();
          const base64 = String(dataUrl.split(",")[1] || "");
          if (!base64) throw new Error("Could not read the PDF.");
          if (!signerEmail.value.trim()) throw new Error("Signer email is required.");
          const payload = await contractsApi("/esign", {
            method: "POST",
            body: JSON.stringify({
              filename: file.name,
              pdfBase64: base64,
              ...(title.value.trim() ? { title: title.value.trim() } : {}),
              signers: [{ email: signerEmail.value.trim(), ...(signerNameInput.value.trim() ? { name: signerNameInput.value.trim() } : {}) }],
              ...(recordId.value.trim() ? { recordId: recordId.value.trim() } : {}),
            }),
          });
          draft = { base64, document: payload?.document };
          const list = el(documentRef, "dl", "dk-dl");
          for (const [term, value] of [
            ["Pages", String(payload?.document?.pages ?? "")],
            ["Size", formatBytes(payload?.document?.sizeBytes)],
            ["Signer", signerEmail.value.trim()],
          ]) list.append(el(documentRef, "dt", "", term), el(documentRef, "dd", "", value));
          preview.append(list);
          status.textContent = "Ready to send. The signer gets one expiring link by email.";
          send.disabled = false;
        } catch (caught) { status.textContent = caught?.message || "Check failed"; }
      };
      check.addEventListener("click", runDryRun);
      send.addEventListener("click", async () => {
        if (!draft) {
          status.textContent = "Check the request first.";
          return;
        }
        status.textContent = "Sending…";
        send.disabled = true;
        try {
          const { file } = await readFile();
          await contractsApi("/esign", {
            method: "POST",
            body: JSON.stringify({
              filename: file.name,
              pdfBase64: draft.base64,
              ...(title.value.trim() ? { title: title.value.trim() } : {}),
              signers: [{ email: signerEmail.value.trim(), ...(signerNameInput.value.trim() ? { name: signerNameInput.value.trim() } : {}) }],
              ...(recordId.value.trim() ? { recordId: recordId.value.trim() } : {}),
              send: true,
            }),
          });
          dialog.close();
          actionNotice = "Signing link sent to the signer.";
          contractsLoaded = false;
          loadContracts();
        } catch (caught) {
          status.textContent = caught?.message || "Send failed";
          send.disabled = false;
        }
      });
      footEl.append(check, send);
    };
    dial("New signing request", build);
  }

  function renderDocumentsSurface() {
    const route = getActiveWorkspaceRoute();
    if (route?.view !== "documents") return;
    const tab = currentTab();
    setRouteTitle(tab === "signing" ? "Documents · Signing" : "Documents · Library");
    if (tab === "signing") {
      if (!contractsLoading && !contractsLoaded && !contractsFailed) loadContracts();
    } else {
      const key = filtersKey(currentFilters());
      if (!libraryLoading && libraryLoadedKey !== key && libraryFailedKey !== key) loadLibrary();
    }
    // The surface keeps one root, so a repaint of the list leaves an open
    // record dialog (mounted beside it) alone.
    const root = surfaceRoot;
    root.replaceChildren();
    if (actionError) {
      root.append(callout(actionError));
      actionError = "";
    }
    if (actionNotice) {
      const note = callout(actionNotice, "success");
      root.append(note);
      actionNotice = "";
    }
    if (tab === "signing") {
      header(root, tab, "New signing request", openSigningRequestDialog);
      renderSigning(root);
    } else {
      header(root, tab, "Upload", openUploadDialog);
      renderLibraryFilters(root);
      renderLibraryGroups(root);
    }
    if (root.parentElement !== documentList) documentList.replaceChildren(root);
    records.sync();
  }

  return { renderDocumentsSurface, reloadDocuments: renderDocumentsSurface };
}
