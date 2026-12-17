import { createPageHeader } from "./operations-overview.js";

function el(documentRef, tag, className, text = "") {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const DOC_TYPES = [
  ["certificate", "Certificate"],
  ["contract", "Contract"],
  ["filing", "Filing"],
  ["policy", "Policy"],
  ["report", "Report"],
  ["evidence", "Evidence"],
  ["other", "Other"],
];

const LIFECYCLES = [
  ["long-lived", "Long-lived"],
  ["task-only", "Task-only"],
];

const STATUS_LABEL = {
  draft: "Draft",
  sent: "Sent",
  viewed: "Viewed",
  partially_signed: "Partially signed",
  signed: "Signed",
  declined: "Declined",
  expired: "Expired",
  voided: "Voided",
};

const STATUS_BADGE = {
  signed: "dk-badge--success",
  declined: "dk-badge--danger",
  expired: "dk-badge--danger",
  voided: "dk-badge--danger",
  sent: "dk-badge--info",
  viewed: "dk-badge--info",
  partially_signed: "dk-badge--info",
  draft: "dk-badge--warning",
};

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
    const target = new URL(url, origin).toString();
    documentRef.defaultView?.open?.(target, "_blank", "noopener");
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

  function formatDate(value) {
    return String(value || "").slice(0, 10) || "n/a";
  }

  function formatBytes(value) {
    const size = Number(value);
    if (!Number.isFinite(size) || size < 0) return "";
    if (size < 1024) return `${size} B`;
    if (size < 1048576) return `${Math.round(size / 102.4) / 10} KB`;
    return `${Math.round(size / 104857.6) / 10} MB`;
  }

  function docTypeLabel(value) {
    return DOC_TYPES.find(([id]) => id === value)?.[1] || value || "Other";
  }

  function lifecycleLabel(value) {
    return LIFECYCLES.find(([id]) => id === value)?.[1] || value;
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
      const table = el(documentRef, "table", "dk-table");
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
        const row = el(documentRef, "tr");
        row.append(el(documentRef, "td", "", formatDate(item.createdAt)));
        const nameCell = el(documentRef, "td");
        const name = el(documentRef, "button", "documents-name", String(item.title || item.filename || "Untitled"));
        name.type = "button";
        name.addEventListener("click", () => openLibraryDetail(item));
        nameCell.append(name);
        if (item.archivedAt) nameCell.append(el(documentRef, "span", "dk-muted", " · archived"));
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

  function describeLibraryItem(item) {
    const rows = [
      ["Title", String(item.title || "")],
      ["File", String(item.filename || "")],
      ["Dossier", String(item.dossier || "")],
      ["Type", docTypeLabel(item.docType)],
      ["Lifecycle", lifecycleLabel(item.lifecycle)],
      ["Size", `${formatBytes(item.sizeBytes)} · sha256 ${String(item.sha256 || "").slice(0, 12)}…`],
      ["Stored", formatDate(item.createdAt)],
    ];
    if (item.sourceTaskId) rows.push(["Filed from", `task file ${item.sourceFileId} on task ${item.sourceTaskId}`]);
    if (item.sourceContractId) rows.push(["Signed as", `contract ${item.sourceContractId}`]);
    if (item.archivedAt) rows.push(["Archived", `${formatDate(item.archivedAt)}${item.archivedReason ? ` (${item.archivedReason})` : ""}`]);
    return rows;
  }

  function openLibraryDetail(item) {
    const detail = (bodyEl, footEl, dialog) => {
      const list = el(documentRef, "dl", "dk-dl dk-dl--divided");
      for (const [term, value] of describeLibraryItem(item)) {
        list.append(el(documentRef, "dt", "", term), el(documentRef, "dd", "", value));
      }
      bodyEl.append(list);
      const status = el(documentRef, "p", "dk-muted", "");
      bodyEl.append(status);
      const preview = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Preview");
      preview.type = "button";
      preview.addEventListener("click", async () => {
        status.textContent = "Preparing preview…";
        try {
          const payload = await api(`/${encodeURIComponent(item.id)}/preview`);
          status.textContent = "";
          if (payload?.previewUrl) openUrl(payload.previewUrl);
        } catch (caught) { status.textContent = caught?.message || "Preview is unavailable"; }
      });
      const download = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Download");
      download.type = "button";
      download.addEventListener("click", () => downloadLibraryDocument(item, status));
      const verify = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Verify");
      verify.type = "button";
      verify.addEventListener("click", async () => {
        status.textContent = "Verifying stored bytes…";
        try {
          const payload = await api(`/${encodeURIComponent(item.id)}/verify`, { method: "POST" });
          status.textContent = payload?.intact
            ? `Intact: stored bytes match sha256 ${String(payload.expected || "").slice(0, 12)}…`
            : `Mismatch: expected ${payload?.expected}, stored ${payload?.actual}`;
        } catch (caught) { status.textContent = caught?.message || "Verification failed"; }
      });
      const edit = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Edit");
      edit.type = "button";
      edit.addEventListener("click", () => { dialog.close(); openLibraryEdit(item); });
      footEl.append(preview, download, verify, edit);
      if (!item.archivedAt) {
        const archive = el(documentRef, "button", "dk-button dk-button--sm", "Archive");
        archive.type = "button";
        archive.addEventListener("click", async () => {
          status.textContent = "Archiving…";
          try {
            await api(`/${encodeURIComponent(item.id)}/archive`, { method: "POST", body: JSON.stringify({}) });
            status.textContent = "";
            dialog.close();
            actionNotice = "Archived. The file, its links and backups are kept.";
            loadLibrary();
          } catch (caught) { status.textContent = caught?.message || "Archive failed"; }
        });
        footEl.append(archive);
      } else {
        const restore = el(documentRef, "button", "dk-button dk-button--primary dk-button--sm", "Restore");
        restore.type = "button";
        restore.addEventListener("click", async () => {
          status.textContent = "Restoring…";
          try {
            await api(`/${encodeURIComponent(item.id)}/restore`, { method: "POST", body: JSON.stringify({}) });
            dialog.close();
            actionNotice = "Restored to the library.";
            loadLibrary();
          } catch (caught) { status.textContent = caught?.message || "Restore failed"; }
        });
        footEl.append(restore);
      }
    };
    dial(String(library.find((entry) => entry.id === item.id)?.title || item.title || "Document"), detail);
  }

  function openLibraryEdit(item) {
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
          await api(`/${encodeURIComponent(item.id)}`, {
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
          loadLibrary();
        } catch (caught) { status.textContent = caught?.message || "Save failed"; }
      });
      footEl.append(save);
    };
    dial(`Edit ${item.title || "document"}`, edit);
  }

  async function downloadLibraryDocument(item, status) {
    try {
      const payload = await api(`/${encodeURIComponent(item.id)}/download`);
      if (payload?.downloadUrl) openUrl(payload.downloadUrl);
    } catch (caught) {
      if (status) status.textContent = caught?.message || "Download failed";
      else actionError = caught?.message || "Download failed";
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

  function contractStatusBadge(status) {
    return el(documentRef, "span", `dk-badge ${STATUS_BADGE[status] || ""}`, STATUS_LABEL[status] || status || "n/a");
  }

  function signerSummary(contract) {
    const signers = Array.isArray(contract.signers) ? contract.signers : [];
    if (signers.length === 0) return "n/a";
    return signers.map((signer) => {
      const state = signer.signedAt ? " · signed" : signer.emailDeliveryState ? ` · ${signer.emailDeliveryState}` : "";
      return `${signer.name || signer.email}${state}`;
    }).join("; ");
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
    for (const [label, hide] of [["Document", ""], ["Signer", "documents-hide-phone"], ["Status", ""], ["Updated", "documents-hide-phone"], ["", ""]]) {
      headRow.append(el(documentRef, "th", hide, label));
    }
    head.append(headRow);
    table.append(head);
    const bodyEl = el(documentRef, "tbody");
    const ordered = [...contracts].sort((left, right) => String(right.updatedAt || "").localeCompare(String(left.updatedAt || "")));
    for (const contract of ordered) {
      const row = el(documentRef, "tr");
      const title = String(contract.document?.title || contract.terms?.company || contract.id);
      row.append(el(documentRef, "td", "", title));
      row.append(el(documentRef, "td", "documents-hide-phone", signerSummary(contract)));
      const statusCell = el(documentRef, "td");
      statusCell.append(contractStatusBadge(contract.status));
      row.append(statusCell);
      row.append(el(documentRef, "td", "documents-hide-phone", formatDate(contract.updatedAt)));
      const actions = el(documentRef, "td");
      const details = el(documentRef, "button", "documents-action", "Details");
      details.type = "button";
      details.addEventListener("click", () => openContractDetail(contract.id));
      actions.append(details);
      row.append(actions);
      bodyEl.append(row);
    }
    table.append(bodyEl);
    card.append(table);
    root.append(card);
  }

  async function refreshContract(id) {
    const payload = await contractsApi(`/${encodeURIComponent(id)}`);
    const next = payload?.contract;
    if (!next) return null;
    const index = contracts.findIndex((entry) => entry.id === id);
    if (index >= 0) contracts[index] = next;
    else contracts.push(next);
    return next;
  }

  function openContractDetail(id) {
    const build = (bodyEl, footEl, dialog) => {
      const status = el(documentRef, "p", "dk-muted", "Loading…");
      bodyEl.append(status);
      const actions = el(documentRef, "div", "dk-stack");
      bodyEl.append(actions);
      const paint = async () => {
        let contract = contracts.find((entry) => entry.id === id);
        try {
          contract = (await refreshContract(id)) || contract;
        } catch (caught) {
          status.textContent = caught?.message || "Signing request is unavailable";
          return;
        }
        if (!contract) {
          status.textContent = "Signing request not found.";
          return;
        }
        status.textContent = "";
        actions.replaceChildren();
        const list = el(documentRef, "dl", "dk-dl dk-dl--divided");
        const rows = [
          ["Document", String(contract.document?.title || contract.terms?.company || contract.id)],
          ["Status", STATUS_LABEL[contract.status] || contract.status || "n/a"],
          ["Signer", signerSummary(contract)],
          ["Signed PDF", contract.signedPdf ? `sha256 ${String(contract.signedPdf.sha256 || "").slice(0, 12)}…` : "Not signed yet"],
        ];
        if (contract.recordId) rows.push(["Filed on", `${contract.recordKind || "record"} ${contract.recordId}`]);
        for (const [term, value] of rows) list.append(el(documentRef, "dt", "", term), el(documentRef, "dd", "", value));
        actions.append(list);
        const auditWrap = el(documentRef, "details", "documents-audit");
        const auditSummary = el(documentRef, "summary", "", "Audit trail");
        const auditList = el(documentRef, "ul", "documents-audit__list");
        const loadAudit = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Load audit trail");
        loadAudit.type = "button";
        loadAudit.addEventListener("click", async () => {
          loadAudit.disabled = true;
          try {
            const payload = await contractsApi(`/${encodeURIComponent(id)}/audit`);
            auditList.replaceChildren();
            for (const event of payload?.items || []) {
              auditList.append(el(documentRef, "li", "", `${String(event.createdAt || "").slice(0, 16)} · ${event.action || ""}${event.detail ? `: ${event.detail}` : ""}`));
            }
            if (auditList.children.length === 0) auditList.append(el(documentRef, "li", "", "No audit events yet."));
          } catch (caught) { auditList.append(el(documentRef, "li", "", caught?.message || "Audit is unavailable")); }
          finally { loadAudit.disabled = false; }
        });
        auditWrap.append(auditSummary, auditList, loadAudit);
        actions.append(auditWrap);

        const row = el(documentRef, "div", "documents-actions");
        const detailStatus = el(documentRef, "p", "dk-muted", "");
        if (contract.signedPdf) {
          const download = el(documentRef, "a", "dk-button dk-button--secondary dk-button--sm", "Download PDF");
          download.href = `/api/contracts/${encodeURIComponent(id)}/pdf?which=signed`;
          download.target = "_blank";
          download.rel = "noopener";
          const verify = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Verify");
          verify.type = "button";
          verify.addEventListener("click", async () => {
            detailStatus.textContent = "Verifying…";
            try {
              const payload = await contractsApi(`/${encodeURIComponent(id)}/verify`, { method: "POST", body: JSON.stringify({}) });
              detailStatus.textContent = payload?.intact ? "Intact: the stored PDF matches its recorded hash." : "Mismatch: the stored PDF changed.";
            } catch (caught) { detailStatus.textContent = caught?.message || "Verification failed"; }
          });
          const file = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Save to library");
          file.type = "button";
          file.addEventListener("click", async () => {
            detailStatus.textContent = "Filing…";
            try {
              const payload = await api("/file-from-contract", { method: "POST", body: JSON.stringify({ contractId: id }) });
              detailStatus.textContent = payload?.reused ? "Already in the library." : "Filed in the library.";
            } catch (caught) { detailStatus.textContent = caught?.message || "Filing failed"; }
          });
          row.append(download, verify, file);
        }
        if (contract.status !== "signed" && contract.status !== "declined") {
          const resend = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Resend link");
          resend.type = "button";
          resend.addEventListener("click", async () => {
            detailStatus.textContent = "Resending…";
            try {
              await contractsApi(`/${encodeURIComponent(id)}/resend`, { method: "POST", body: JSON.stringify({}) });
              await refreshContract(id);
              detailStatus.textContent = "A fresh link was emailed to the signer.";
              renderDocumentsSurface();
              dialog.close();
            } catch (caught) { detailStatus.textContent = caught?.message || "Resend failed"; }
          });
          row.append(resend);
        }
        actions.append(row, detailStatus);
      };
      paint();
    };
    dial("Signing request", build);
  }

  function openSigningRequestDialog() {
    const build = (bodyEl, footEl, dialog) => {
      const fileInput = documentRef.createElement("input");
      fileInput.type = "file";
      fileInput.accept = "application/pdf,.pdf";
      const title = textInput("", "Defaults to the file name");
      const signerEmail = textInput("", "signer@example.org");
      signerEmail.type = "email";
      const signerName = textInput("", "Optional display name");
      const recordId = textInput("", "Optional CRM deal, organization or contact id");
      const status = el(documentRef, "p", "dk-muted", "Dry run first: nothing is created and no email is sent.");
      const preview = el(documentRef, "div", "documents-dryrun");
      bodyEl.append(
        field("PDF (already signed by DataTalks.Club)", fileInput),
        field("Title", title),
        field("Signer email", signerEmail),
        field("Signer name", signerName),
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
              signer: { email: signerEmail.value.trim(), ...(signerName.value.trim() ? { name: signerName.value.trim() } : {}) },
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
              signer: { email: signerEmail.value.trim(), ...(signerName.value.trim() ? { name: signerName.value.trim() } : {}) },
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
    const root = el(documentRef, "div", "documents-surface");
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
    documentList.replaceChildren(root);
  }

  return { renderDocumentsSurface, reloadDocuments: renderDocumentsSurface };
}
