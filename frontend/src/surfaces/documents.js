import { createPageHeader } from "./operations-overview.js";

const LIBRARY_SCOPE = "library";

export const LIBRARY_DOC_TYPES = Object.freeze([
  "contract",
  "invoice",
  "receipt",
  "statement",
  "policy",
  "certificate",
  "report",
  "other",
]);

function openDialog(dialog) {
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
}

function closeDialog(dialog) {
  if (typeof dialog.close === "function") dialog.close();
  else if (typeof dialog.removeAttribute === "function") dialog.removeAttribute("open");
}

function h(documentRef, tag, className = "", ...children) {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  for (const child of children.flat(5)) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === "string" || typeof child === "number") {
      node.append(documentRef.createTextNode(String(child)));
    } else {
      node.append(child);
    }
  }
  return node;
}

function link(documentRef, className, href, text) {
  const node = h(documentRef, "a", className, text);
  node.href = href;
  return node;
}

function quietButton(documentRef, text, onClick) {
  const button = h(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", text);
  button.type = "button";
  button.addEventListener("click", onClick);
  return button;
}

function formatDate(value) {
  const raw = String(value || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return "—";
  return raw;
}

function formatSize(bytes) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size < 0) return "—";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function errorCallout(documentRef, error, fallback) {
  const box = h(documentRef, "div", "dk-callout dk-callout--danger",
    h(documentRef, "strong", "", "Could not load."),
    h(documentRef, "span", "", ` ${error?.message || fallback}`));
  box.setAttribute("role", "alert");
  return box;
}

function emptyState(documentRef, title, body) {
  return h(documentRef, "div", "dk-empty",
    h(documentRef, "strong", "dk-empty__title", title),
    h(documentRef, "p", "dk-empty__desc", body));
}

export function createDocumentsSurface(context) {
  const {
    documentList,
    documentRef = document,
    getActiveWorkspaceRoute,
    navigateCanonicalWorkspace,
    request,
    setRouteTitle,
    workApiUrl,
  } = context;

  let generation = 0;

  function currentRoute() {
    return getActiveWorkspaceRoute?.() || { path: "/documents", params: new URLSearchParams() };
  }

  function isSigningTab() {
    return currentRoute().path === "/documents/signing";
  }

  function go(path, params) {
    navigateCanonicalWorkspace(path, params || {});
  }

  function tabs(active) {
    const bar = h(documentRef, "div", "dk-tabs");
    bar.setAttribute("role", "tablist");
    bar.setAttribute("aria-label", "Documents");
    for (const [path, label] of [["/documents", "Library"], ["/documents/signing", "Signing"]]) {
      const selected = (path === "/documents/signing") === (active === "signing");
      const tab = h(documentRef, "button", "dk-tab", label);
      tab.type = "button";
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(selected));
      if (selected) tab.setAttribute("aria-current", "page");
      tab.addEventListener("click", () => {
        if ((path === "/documents/signing") !== isSigningTab()) go(path, {});
      });
      bar.append(tab);
    }
    return bar;
  }

  function header(title, subtitle, actions) {
    return createPageHeader({ title, subtitle, actions, documentRef });
  }

  // ── Library ──────────────────────────────────────────────────────────

  async function fetchLibrary() {
    const files = [];
    let cursor;
    do {
      const query = { taskId: LIBRARY_SCOPE, ...(cursor ? { cursor } : {}) };
      const payload = await request(workApiUrl("/api/files", query));
      const items = Array.isArray(payload?.files?.items) ? payload.files.items : [];
      files.push(...items);
      cursor = payload?.files?.nextCursor || null;
    } while (cursor);
    return files.sort((left, right) =>
      String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
  }

  function applyLibraryFilters(files, { q, dossier, type }) {
    const query = q.trim().toLowerCase();
    return files.filter((file) => {
      if (dossier && String(file.dossier || "") !== dossier) return false;
      if (type && String(file.docType || "") !== type) return false;
      if (!query) return true;
      return [file.filename, file.dossier, file.docType]
        .filter(Boolean).some((value) => String(value).toLowerCase().includes(query));
    });
  }

  function groupByDossier(files) {
    const groups = new Map();
    for (const file of files) {
      const key = String(file.dossier || "").trim() || "Unfiled";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(file);
    }
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  }

  async function downloadFile(file, anchorHost) {
    const payload = await request(workApiUrl(`/api/files/${encodeURIComponent(file.id)}/download`));
    const url = String(payload?.downloadUrl || "");
    if (!url) throw new Error("No download link was issued");
    const anchor = documentRef.createElement("a");
    anchor.href = url;
    anchor.download = file.filename || "download";
    anchor.rel = "noopener";
    (anchorHost || documentList).append(anchor);
    if (typeof anchor.click === "function") anchor.click();
    anchor.remove();
    return url;
  }

  function uploadDialog(dossiers, onUploaded) {
    const dialog = h(documentRef, "dialog", "surface-dialog dk-dialog doc-upload-dialog");
    dialog.setAttribute("aria-labelledby", "doc-upload-title");
    const form = h(documentRef, "form", "doc-upload");
    form.method = "dialog";
    const heading = h(documentRef, "h2", "", "Upload document");
    heading.id = "doc-upload-title";
    const close = h(documentRef, "button", "dk-icon-button", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    close.addEventListener("click", () => closeDialog(dialog));

    const field = (label, control) => h(documentRef, "label", "doc-field",
      h(documentRef, "span", "dk-label", label), control);
    const picker = h(documentRef, "input", "dk-input");
    picker.type = "file";
    picker.name = "file";
    picker.required = true;
    const dossierInput = h(documentRef, "input", "dk-input");
    dossierInput.name = "dossier";
    dossierInput.placeholder = "e.g. Company";
    dossierInput.setAttribute("list", "doc-dossier-options");
    const dossierList = h(documentRef, "datalist", "");
    dossierList.id = "doc-dossier-options";
    for (const name of dossiers) {
      const option = documentRef.createElement("option");
      option.value = name;
      dossierList.append(option);
    }
    const typeSelect = h(documentRef, "select", "dk-select");
    typeSelect.name = "docType";
    for (const value of ["", ...LIBRARY_DOC_TYPES]) {
      const option = h(documentRef, "option", "", value === "" ? "No type" : value);
      option.value = value;
      typeSelect.append(option);
    }
    const error = h(documentRef, "p", "dk-field-error");
    error.hidden = true;
    error.setAttribute("role", "alert");
    const submit = h(documentRef, "button", "dk-button dk-button--primary", "Upload");
    submit.type = "submit";
    const cancel = h(documentRef, "button", "dk-button dk-button--secondary", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => closeDialog(dialog));

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const files = picker.files ? [...picker.files] : [];
      if (files.length !== 1) {
        error.textContent = "Choose one file to upload.";
        error.hidden = false;
        return;
      }
      submit.disabled = true;
      error.hidden = true;
      try {
        const data = new FormData();
        data.append("taskId", LIBRARY_SCOPE);
        const dossier = dossierInput.value.trim();
        if (dossier) data.append("dossier", dossier);
        if (typeSelect.value) data.append("docType", typeSelect.value);
        data.append("file", files[0], files[0].name || "upload");
        await request(workApiUrl("/api/files"), { method: "POST", body: data });
        closeDialog(dialog);
        onUploaded();
      } catch (caught) {
        error.textContent = caught?.message || "Upload failed";
        error.hidden = false;
      } finally {
        submit.disabled = false;
      }
    });
    form.append(
      h(documentRef, "div", "dk-dialog__head", heading, close),
      h(documentRef, "div", "dk-dialog__body dk-stack",
        field("File", picker), field("Dossier", dossierInput), dossierList, field("Type", typeSelect), error),
      h(documentRef, "div", "dk-dialog__foot", cancel, submit));
    dialog.append(form);
    return dialog;
  }

  function libraryRow(file, reload) {
    const row = h(documentRef, "tr", "");
    const download = quietButton(documentRef, "Download", async () => {
      download.disabled = true;
      try {
        await downloadFile(file, row);
      } catch (caught) {
        download.textContent = caught?.message || "Download failed";
        download.disabled = false;
        return;
      }
      download.disabled = false;
    });
    const remove = quietButton(documentRef, "Delete", async () => {
      if (remove.dataset.armed) {
        remove.disabled = true;
        try {
          await request(workApiUrl(`/api/files/${encodeURIComponent(file.id)}`), { method: "DELETE" });
        } catch (caught) {
          remove.textContent = caught?.message || "Delete failed";
          delete remove.dataset.armed;
          remove.disabled = false;
          return;
        }
        reload();
        return;
      }
      remove.dataset.armed = "1";
      remove.textContent = "Confirm delete";
    });
    row.append(
      h(documentRef, "td", "", formatDate(file.createdAt)),
      h(documentRef, "td", "", file.filename || file.id),
      h(documentRef, "td", "", file.docType || "—"),
      h(documentRef, "td", "", formatSize(file.sizeBytes)),
      h(documentRef, "td", "doc-actions", download, remove),
    );
    return row;
  }

  function libraryTable(document, group, reload) {
    const [name, files] = group;
    const table = h(documentRef, "table", "dk-table");
    const head = h(documentRef, "thead", "",
      h(documentRef, "tr", "",
        h(documentRef, "th", "", "Date"),
        h(documentRef, "th", "", "Name"),
        h(documentRef, "th", "", "Type"),
        h(documentRef, "th", "", "Size"),
        h(documentRef, "th", "", "Actions")));
    const body = h(documentRef, "tbody", "");
    for (const file of files) body.append(libraryRow(file, reload));
    table.append(head, body);
    return h(documentRef, "section", "dk-card doc-group",
      h(documentRef, "h2", "", `${name} (${files.length})`), table);
  }

  async function renderLibrary(surface, params, mine) {
    setRouteTitle("Documents");
    const filters = {
      q: params.get("q") || "",
      dossier: params.get("dossier") || "",
      type: params.get("type") || "",
    };
    const actions = [];
    const upload = h(documentRef, "button", "dk-button dk-button--primary", "Upload");
    upload.type = "button";
    actions.push(upload);
    surface.append(header("Documents", "Important docs, kept where they cannot be lost.", actions), tabs("library"));
    const toolbar = h(documentRef, "div", "dk-toolbar doc-toolbar");
    const search = h(documentRef, "input", "dk-input doc-search");
    search.type = "search";
    search.placeholder = "Search name, dossier or type";
    search.setAttribute("aria-label", "Search documents");
    search.value = filters.q;
    const dossierSelect = h(documentRef, "select", "dk-select");
    dossierSelect.setAttribute("aria-label", "Dossier");
    const typeSelect = h(documentRef, "select", "dk-select");
    typeSelect.setAttribute("aria-label", "Document type");
    toolbar.append(search, dossierSelect, typeSelect);
    surface.append(toolbar);
    const results = h(documentRef, "div", "dk-stack doc-results",
      h(documentRef, "p", "dk-muted", "Loading documents…"));
    surface.append(results);

    let submitted = false;
    const submitFilters = () => {
      if (submitted) return;
      submitted = true;
      go("/documents", {
        ...(search.value.trim() ? { q: search.value.trim() } : {}),
        ...(dossierSelect.value ? { dossier: dossierSelect.value } : {}),
        ...(typeSelect.value ? { type: typeSelect.value } : {}),
      });
    };
    search.addEventListener("change", submitFilters);
    search.addEventListener("keydown", (event) => {
      if (event.key === "Enter") event.preventDefault();
    });
    dossierSelect.addEventListener("change", submitFilters);
    typeSelect.addEventListener("change", submitFilters);

    let files = [];
    try {
      files = await fetchLibrary();
    } catch (caught) {
      if (mine !== generation) return;
      results.replaceChildren(errorCallout(documentRef, caught, "The document library is unavailable."));
      return;
    }
    if (mine !== generation) return;

    const dossiers = [...new Set(files.map((file) => String(file.dossier || "").trim()).filter(Boolean))].sort();
    const fillSelect = (select, label, values, current) => {
      select.replaceChildren();
      const all = h(documentRef, "option", "", label);
      all.value = "";
      select.append(all);
      for (const value of values) {
        const option = h(documentRef, "option", "", value);
        option.value = value;
        select.append(option);
      }
      select.value = values.includes(current) ? current : "";
    };
    fillSelect(dossierSelect, "All dossiers", dossiers, filters.dossier);
    fillSelect(typeSelect, "All types", LIBRARY_DOC_TYPES, filters.type);

    const dialog = uploadDialog(dossiers, () => void renderDocumentsSurface());
    surface.append(dialog);
    upload.addEventListener("click", () => openDialog(dialog));

    const visible = applyLibraryFilters(files, filters);
    if (files.length === 0) {
      results.replaceChildren(emptyState(documentRef,
        "No documents yet",
        "Upload the first important doc so it is kept here instead of a chat thread."));
      return;
    }
    if (visible.length === 0) {
      results.replaceChildren(emptyState(documentRef,
        "No documents match",
        "Clear the search or choose another dossier or type."));
      return;
    }
    results.replaceChildren(
      ...groupByDossier(visible).map((group) => libraryTable(documentRef, group, () => void renderDocumentsSurface())));
  }

  // ── Signing ──────────────────────────────────────────────────────────

  function signerProgress(contract) {
    const signers = Array.isArray(contract.signers) ? contract.signers : [];
    const done = signers.filter((signer) => signer.signedAt).length;
    return signers.length === 0 ? "—" : `${done}/${signers.length} signed`;
  }

  function contractTitle(contract) {
    return contract?.document?.title || contract?.document?.filename || contract?.id || "Contract";
  }

  async function verifyContract(contract, button) {
    button.disabled = true;
    try {
      const result = await request(workApiUrl(`/api/sponsor-crm/contracts/${encodeURIComponent(contract.id)}/verify`), { method: "POST" });
      button.textContent = result?.intact ? "Verified intact" : "Tamper detected";
    } catch (caught) {
      button.textContent = caught?.message || "Verify failed";
      button.disabled = false;
    }
  }

  async function toggleAudit(contract, button, slot, row) {
    if (slot.firstChild) {
      slot.replaceChildren();
      row.hidden = true;
      button.setAttribute("aria-expanded", "false");
      return;
    }
    button.disabled = true;
    try {
      const payload = await request(workApiUrl(`/api/sponsor-crm/contracts/${encodeURIComponent(contract.id)}/audit`));
      const events = Array.isArray(payload?.items) ? payload.items : [];
      const list = h(documentRef, "ul", "doc-audit");
      for (const event of events.slice(-8).reverse()) {
        list.append(h(documentRef, "li", "",
          `${String(event.at || event.createdAt || "").slice(0, 16).replace("T", " ")} · ${event.action || "event"}${event.actorId ? ` · ${event.actorId}` : ""}`));
      }
      slot.replaceChildren(events.length === 0
        ? h(documentRef, "p", "dk-muted", "No audit events yet.")
        : list);
      row.hidden = false;
      button.setAttribute("aria-expanded", "true");
    } catch (caught) {
      slot.replaceChildren(errorCallout(documentRef, caught, "The audit trail is unavailable."));
      row.hidden = false;
    } finally {
      button.disabled = false;
    }
  }

  async function downloadContractPdf(contract, button, { filename } = {}) {
    button.disabled = true;
    try {
      const anchor = documentRef.createElement("a");
      anchor.href = workApiUrl(`/api/sponsor-crm/contracts/${encodeURIComponent(contract.id)}/pdf`, { which: "signed" });
      anchor.download = filename || `${contractTitle(contract)}.pdf`;
      anchor.rel = "noopener";
      documentList.append(anchor);
      if (typeof anchor.click === "function") anchor.click();
      anchor.remove();
    } finally {
      button.disabled = false;
    }
  }

  // A signed contract is worth keeping: fetch the signed PDF as a blob and
  // file it in the library under the Signing dossier, so it cannot be lost.
  async function saveContractToLibrary(contract, button) {
    button.disabled = true;
    const previous = button.textContent;
    button.textContent = "Saving…";
    try {
      const blob = await request(
        workApiUrl(`/api/sponsor-crm/contracts/${encodeURIComponent(contract.id)}/pdf`, { which: "signed" }),
        { responseType: "blob" });
      const data = new FormData();
      data.append("taskId", LIBRARY_SCOPE);
      data.append("dossier", "Signing");
      data.append("docType", "contract");
      data.append("file", blob, `${contractTitle(contract)}.pdf`);
      await request(workApiUrl("/api/files"), { method: "POST", body: data });
      button.textContent = "Saved to library";
    } catch (caught) {
      button.textContent = previous;
      button.disabled = false;
      throw caught;
    }
  }

  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunk = 8192;
    for (let offset = 0; offset < bytes.length; offset += chunk) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
    }
    return btoa(binary);
  }

  function fileToBase64(file) {
    if (typeof file.arrayBuffer === "function") {
      return file.arrayBuffer().then(arrayBufferToBase64);
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || "");
        resolve(result.includes(",") ? result.slice(result.indexOf(",") + 1) : result);
      };
      reader.onerror = () => reject(reader.error || new Error("Could not read the PDF"));
      reader.readAsDataURL(file);
    });
  }

  function signingDialog(onSent) {
    const dialog = h(documentRef, "dialog", "surface-dialog dk-dialog doc-sign-dialog");
    dialog.setAttribute("aria-labelledby", "doc-sign-title");
    const form = h(documentRef, "form", "doc-sign");
    form.method = "dialog";
    const heading = h(documentRef, "h2", "", "New signing request");
    heading.id = "doc-sign-title";
    const close = h(documentRef, "button", "dk-icon-button", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    close.addEventListener("click", () => closeDialog(dialog));

    const field = (label, control) => h(documentRef, "label", "doc-field",
      h(documentRef, "span", "dk-label", label), control);
    const picker = h(documentRef, "input", "dk-input");
    picker.type = "file";
    picker.accept = "application/pdf,.pdf";
    picker.required = true;
    const nameInput = h(documentRef, "input", "dk-input");
    nameInput.required = true;
    nameInput.placeholder = "Signer name";
    const emailInput = h(documentRef, "input", "dk-input");
    emailInput.type = "email";
    emailInput.required = true;
    emailInput.placeholder = "signer@example.com";
    const preview = h(documentRef, "div", "dk-stack doc-sign-preview");
    preview.hidden = true;
    const error = h(documentRef, "p", "dk-field-error");
    error.hidden = true;
    error.setAttribute("role", "alert");
    const check = h(documentRef, "button", "dk-button dk-button--secondary", "Check document");
    check.type = "button";
    const send = h(documentRef, "button", "dk-button dk-button--primary", "Send signing request");
    send.type = "button";
    send.disabled = true;
    const cancel = h(documentRef, "button", "dk-button dk-button--secondary", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => closeDialog(dialog));

    let draft = null;
    check.addEventListener("click", async () => {
      const files = picker.files ? [...picker.files] : [];
      if (files.length !== 1 || !nameInput.value.trim() || !emailInput.value.trim()) {
        error.textContent = "Choose a PDF and enter the signer name and email first.";
        error.hidden = false;
        return;
      }
      check.disabled = true;
      error.hidden = true;
      try {
        const pdfBase64 = await fileToBase64(files[0]);
        const result = await request(workApiUrl("/api/sponsor-crm/contracts/esign"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            filename: files[0].name || "document.pdf",
            pdfBase64,
            signer: { name: nameInput.value.trim(), email: emailInput.value.trim() },
          }),
        });
        draft = { ...(result?.document || {}), pdfBase64, filename: files[0].name || "document.pdf" };
        preview.replaceChildren(
          h(documentRef, "p", "dk-muted",
            `${draft.title || draft.filename} · ${draft.pages ?? "?"} pages · ${formatSize(draft.sizeBytes)} · to ${draft.signer?.email || ""}`),
          h(documentRef, "p", "", "Checked: nothing was created and no email was sent. Sending emails the signing link."));
        preview.hidden = false;
        send.disabled = false;
      } catch (caught) {
        error.textContent = caught?.message || "The document check failed";
        error.hidden = false;
        preview.hidden = true;
        send.disabled = true;
      } finally {
        check.disabled = false;
      }
    });
    send.addEventListener("click", async () => {
      if (!draft) return;
      send.disabled = true;
      error.hidden = true;
      try {
        await request(workApiUrl("/api/sponsor-crm/contracts/esign"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            filename: draft.filename,
            pdfBase64: draft.pdfBase64,
            title: draft.title,
            signer: { name: nameInput.value.trim(), email: emailInput.value.trim() },
            send: true,
          }),
        });
        closeDialog(dialog);
        onSent();
      } catch (caught) {
        error.textContent = caught?.message || "Sending failed";
        error.hidden = false;
        send.disabled = false;
      }
    });

    form.append(
      h(documentRef, "div", "dk-dialog__head", heading, close),
      h(documentRef, "div", "dk-dialog__body dk-stack",
        field("PDF document", picker), field("Signer name", nameInput), field("Signer email", emailInput),
        preview, error),
      h(documentRef, "div", "dk-dialog__foot", cancel, check, send));
    dialog.append(form);
    return dialog;
  }

  function signingRow(contract) {
    const row = h(documentRef, "tr", "");
    const auditSlot = h(documentRef, "td", "doc-audit-slot");
    auditSlot.colSpan = 5;
    const auditRow = h(documentRef, "tr", "doc-audit-row");
    auditRow.hidden = true;
    const verify = quietButton(documentRef, "Verify", () => void verifyContract(contract, verify));
    const audit = quietButton(documentRef, "Audit", () => void toggleAudit(contract, audit, auditSlot, auditRow));
    audit.setAttribute("aria-expanded", "false");
    const download = quietButton(documentRef, "Download", () => void downloadContractPdf(contract, download));
    const save = quietButton(documentRef, "Save to library", async () => {
      try {
        await saveContractToLibrary(contract, save);
      } catch (caught) {
        save.textContent = caught?.message || "Save failed";
        save.disabled = false;
      }
    });
    row.append(
      h(documentRef, "td", "", contractTitle(contract)),
      h(documentRef, "td", "", h(documentRef, "span", "dk-badge", String(contract.status || "unknown"))),
      h(documentRef, "td", "", signerProgress(contract)),
      h(documentRef, "td", "", formatDate(contract.updatedAt)),
      h(documentRef, "td", "doc-actions", verify, audit, download, save),
    );
    auditRow.append(auditSlot);
    return [row, auditRow];
  }

  async function renderSigning(surface, mine) {
    setRouteTitle("Signing");
    const primary = h(documentRef, "button", "dk-button dk-button--primary", "New signing request");
    primary.type = "button";
    surface.append(
      header("Documents", "Contracts sent for signing through DataOps, with their tamper trail.", [primary]),
      tabs("signing"));
    const results = h(documentRef, "div", "dk-stack doc-results",
      h(documentRef, "p", "dk-muted", "Loading signing requests…"));
    surface.append(results);
    const dialog = signingDialog(() => void renderDocumentsSurface());
    surface.append(dialog);
    primary.addEventListener("click", () => openDialog(dialog));

    let contracts = [];
    try {
      const payload = await request(workApiUrl("/api/sponsor-crm/contracts"));
      contracts = Array.isArray(payload?.items) ? payload.items : [];
    } catch (caught) {
      if (mine !== generation) return;
      results.replaceChildren(errorCallout(documentRef, caught, "Signing requests are unavailable."));
      return;
    }
    if (mine !== generation) return;
    if (contracts.length === 0) {
      results.replaceChildren(emptyState(documentRef,
        "No signing requests yet",
        "Send the first contract for signing: the request, delivery and signature land in the audit trail."));
      return;
    }
    const table = h(documentRef, "table", "dk-table");
    table.append(h(documentRef, "thead", "",
      h(documentRef, "tr", "",
        h(documentRef, "th", "", "Document"),
        h(documentRef, "th", "", "Status"),
        h(documentRef, "th", "", "Signers"),
        h(documentRef, "th", "", "Updated"),
        h(documentRef, "th", "", "Actions"))));
    const body = h(documentRef, "tbody", "");
    for (const contract of contracts) {
      for (const row of signingRow(contract)) body.append(row);
    }
    table.append(body);
    results.replaceChildren(h(documentRef, "section", "dk-card", table));
  }

  async function renderDocumentsSurface() {
    const mine = ++generation;
    const route = currentRoute();
    const params = route.params || new URLSearchParams();
    documentList.replaceChildren();
    const surface = h(documentRef, "section", "doc-library dk-fill");
    documentList.append(surface);
    if (isSigningTab()) {
      await renderSigning(surface, mine);
      return;
    }
    await renderLibrary(surface, params, mine);
  }

  return { renderDocumentsSurface };
}
