// The dialog that holds one Documents record: a library document
// (`/documents?document=<id>`) or a signing request
// (`/documents/signing?request=<id>`). The address names the record, so a
// reload, a shared link and Back all reopen or close it. Opened from the
// list, the record loads first and the dialog opens complete; opened from
// its address, the dialog shows the record's skeleton once, then the record,
// or says that it was not found or did not load.
import { recordSkeletonMarkup } from "../core/record.js";
import {
  composeLibraryRecord,
  composeSigningRecord,
  historyList,
  libraryTitle,
  nextSigner,
  orderedSigners,
  signerName,
  signingTitle,
} from "./documents-record.js";

const KINDS = {
  document: { path: "/documents", param: "document", noun: "document", list: "Library", fallbackTitle: "Document" },
  request: { path: "/documents/signing", param: "request", noun: "signing request", list: "Signing", fallbackTitle: "Signing request" },
};

export function createDocumentRecordDialogs({
  api, contractsApi, documentList, documentRef = document, getActiveWorkspaceRoute, navigateCanonicalWorkspace, onChanged = () => {}, openEdit,
}) {
  const windowRef = documentRef.defaultView;
  let view = null;
  let opening = "";
  let returnFocusTo = null;

  function el(tag, className, text) {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== "") node.textContent = text;
    return node;
  }

  function button(label, variant, onClick) {
    const node = el("button", `dk-button dk-button--${variant}`, label);
    node.type = "button";
    node.addEventListener("click", onClick);
    return node;
  }

  /** The record the address names, or null when it names none. */
  function routeTarget() {
    const route = getActiveWorkspaceRoute();
    if (route?.view !== "documents") return null;
    const kind = route.path === KINDS.request.path ? "request" : "document";
    const id = route.params?.get?.(KINDS[kind].param) || "";
    return id ? { kind, id } : null;
  }

  function paramsWith(kind, id) {
    const params = new URLSearchParams(getActiveWorkspaceRoute()?.params || "");
    params.delete(KINDS.document.param);
    params.delete(KINDS.request.param);
    if (id) params.set(KINDS[kind].param, id);
    return params;
  }

  async function load(kind, id) {
    if (kind === "document") {
      const payload = await api(`/${encodeURIComponent(id)}`);
      if (!payload?.document) throw Object.assign(new Error("Document not found"), { status: 404 });
      return { item: payload.document, source: payload.source || null };
    }
    const contract = await contractsApi(`/${encodeURIComponent(id)}`);
    if (!contract?.id) throw Object.assign(new Error("Signing request not found"), { status: 404 });
    return { item: contract };
  }

  function drop(current) {
    if (view === current) view = null;
    current.closing = true;
    if (current.dialog.open) current.dialog.close();
    current.dialog.remove();
  }

  /**
   * Focus goes back to the record's row in the list. Closing moves the
   * address, which draws the list again a moment later, so the row is
   * focused again on each repaint until the close has settled.
   */
  function restoreFocus() {
    if (!returnFocusTo || view) return;
    const { kind, id } = returnFocusTo;
    documentList.querySelector(`[data-record-link="${kind}:${id}"]`)?.focus?.({ preventScroll: true });
  }

  function returnFocusAfterClose(current) {
    const target = { kind: current.kind, id: current.id };
    returnFocusTo = target;
    const settle = setTimeout(() => {
      if (returnFocusTo === target) returnFocusTo = null;
    }, 1000);
    settle.unref?.();
  }

  /** Close without touching the address: the address already moved on. */
  function closeSilently() {
    if (view) drop(view);
  }

  function leaveAddress(current) {
    const route = getActiveWorkspaceRoute();
    if (route?.view !== "documents" || route.params?.get?.(KINDS[current.kind].param) !== current.id) return;
    // Opened over the list: closing goes back one entry, so Back afterwards
    // leaves the list instead of reopening the dialog.
    if (current.inPlace && windowRef?.history?.back) {
      windowRef.history.back();
      return;
    }
    navigateCanonicalWorkspace(KINDS[current.kind].path, paramsWith(current.kind, ""), { render: false, history: "replace" });
  }

  function shell(kind, id) {
    const dialog = el("dialog", "dk-dialog documents-record-dialog");
    dialog.dataset.recordDialog = kind;
    const head = el("div", "dk-dialog__head");
    const title = el("h2", "", KINDS[kind].fallbackTitle);
    title.id = `documents-record-title-${kind}`;
    dialog.setAttribute("aria-labelledby", title.id);
    const close = el("button", "dk-icon-button", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    close.addEventListener("click", () => dialog.close());
    head.append(title, close);
    const body = el("div", "dk-dialog__body");
    dialog.append(head, body);
    const current = { kind, id, dialog, title, body, inPlace: false, closing: false, data: null, notice: null, history: null };
    dialog.addEventListener("close", () => {
      if (current.closing) return;
      drop(current);
      returnFocusAfterClose(current);
      leaveAddress(current);
      restoreFocus();
    });
    // A link inside the record goes somewhere else: the dialog steps aside
    // first, and the application's link handling opens the address.
    dialog.addEventListener("click", (event) => {
      const link = event.target?.closest?.("a[href]");
      if (link && !link.getAttribute("target")) drop(current);
    });
    return current;
  }

  function present(current) {
    if (current.dialog.open) return;
    documentList.append(current.dialog);
    current.dialog.showModal();
  }

  function stateBlock(current, { title, text, retry }) {
    const kind = KINDS[current.kind];
    const block = el("div", "dk-empty");
    block.dataset.recordState = retry ? "failed" : "not-found";
    block.setAttribute("role", retry ? "alert" : "status");
    const actions = el("div", "dk-empty__actions");
    if (retry) actions.append(button("Retry", "primary", retry));
    actions.append(button(`Back to ${kind.list}`, "secondary", () => current.dialog.close()));
    block.append(el("p", "dk-empty__title", title), el("p", "dk-empty__desc", text), actions);
    current.title.textContent = kind.fallbackTitle;
    current.body.replaceChildren(block);
  }

  function showLoadFailure(current, error) {
    const noun = KINDS[current.kind].noun;
    if (error?.status === 404 || error?.status === 400) {
      stateBlock(current, {
        title: `This ${noun} does not exist`,
        text: `The link may be incomplete, or the ${noun} was removed.`,
      });
      return;
    }
    stateBlock(current, {
      title: `The ${noun} did not load`,
      text: error?.message || "The server did not answer.",
      retry: () => fill(current),
    });
  }

  /** Load the record into an open dialog: its skeleton once, then the record or the reason. */
  async function fill(current) {
    current.body.replaceChildren();
    current.body.innerHTML = recordSkeletonMarkup(`Loading the ${KINDS[current.kind].noun}`);
    try {
      current.data = await load(current.kind, current.id);
    } catch (error) {
      if (view === current) showLoadFailure(current, error);
      return;
    }
    if (view === current) paint(current);
  }

  function setNotice(current, tone, text, extra = []) {
    current.notice = text ? { tone, text, extra } : null;
    paint(current);
    // The control that was pressed is gone with the repaint: the result takes the focus.
    current.body.querySelector("[data-record-notice]")?.focus?.({ preventScroll: true });
  }

  function noticeNode(current) {
    if (!current.notice) return null;
    const { tone, text, extra } = current.notice;
    const note = el("div", `dk-callout dk-callout--${tone} documents-record__notice`);
    note.setAttribute("role", tone === "danger" ? "alert" : "status");
    note.dataset.recordNotice = tone;
    note.tabIndex = -1;
    note.append(el("span", "", text), ...extra);
    return note;
  }

  /** Run one action of the record: its control is busy meanwhile, a failure is said in the record. */
  async function act(current, event, failed, work) {
    const control = event?.currentTarget || null;
    if (control?.getAttribute?.("aria-busy") === "true") return;
    control?.setAttribute?.("aria-busy", "true");
    try {
      await work();
    } catch (error) {
      control?.removeAttribute?.("aria-busy");
      if (view === current) setNotice(current, "danger", error?.message || failed);
      return;
    }
    control?.removeAttribute?.("aria-busy");
  }

  function openUrl(url) {
    const origin = windowRef?.location?.origin || "https://dataops.local";
    windowRef?.open?.(new URL(url, origin).toString(), "_blank", "noopener");
  }

  function confirmArchive(current, trigger) {
    const item = current.data.item;
    const dialog = el("dialog", "dk-dialog documents-dialog");
    dialog.dataset.documentsConfirm = "archive";
    const head = el("div", "dk-dialog__head");
    head.append(el("h2", "", "Archive document"));
    const body = el("div", "dk-dialog__body");
    const lead = el("p", "");
    lead.append(
      documentRef.createTextNode("Take "),
      el("strong", "", libraryTitle(item)),
      documentRef.createTextNode(" out of the library list? The file, its links and backups are kept. To restore it later, open it by its link."),
    );
    const error = el("p", "dk-field-error");
    error.setAttribute("role", "alert");
    error.hidden = true;
    body.append(lead, error);
    const foot = el("div", "dk-dialog__foot");
    const cancel = button("Cancel", "secondary", () => dialog.close());
    const confirm = button("Archive", "danger", async () => {
      confirm.setAttribute("aria-busy", "true");
      try {
        const payload = await api(`/${encodeURIComponent(item.id)}/archive`, { method: "POST", body: JSON.stringify({}) });
        dialog.close();
        current.data.item = payload?.document || { ...item, archivedAt: new Date().toISOString() };
        onChanged("library");
        if (view === current) setNotice(current, "success", "Archived. It no longer shows in the library list.");
      } catch (caught) {
        confirm.removeAttribute("aria-busy");
        error.textContent = caught?.message || "Archive failed";
        error.hidden = false;
      }
    });
    confirm.dataset.documentsConfirmOk = "";
    foot.append(cancel, confirm);
    dialog.append(head, body, foot);
    dialog.addEventListener("close", () => {
      dialog.remove();
      trigger?.focus?.({ preventScroll: true });
    }, { once: true });
    documentList.append(dialog);
    dialog.showModal();
  }

  function libraryHandlers(current) {
    const path = () => `/${encodeURIComponent(current.id)}`;
    return {
      download: (event) => act(current, event, "Download failed", async () => {
        const payload = await api(`${path()}/download`);
        if (payload?.downloadUrl) openUrl(payload.downloadUrl);
      }),
      preview: (event) => act(current, event, "Preview is unavailable", async () => {
        const payload = await api(`${path()}/preview`);
        if (payload?.previewUrl) openUrl(payload.previewUrl);
      }),
      verify: (event) => act(current, event, "Verification failed", async () => {
        const payload = await api(`${path()}/verify`, { method: "POST" });
        if (payload?.intact) setNotice(current, "success", "The stored file matches its fingerprint.");
        else setNotice(current, "danger", "The stored file no longer matches its recorded fingerprint.");
      }),
      edit: () => openEdit(current.data.item, (saved) => {
        if (saved) current.data.item = saved;
        onChanged("library");
        if (view === current) setNotice(current, "success", "Saved.");
      }),
      archive: (event) => confirmArchive(current, event?.currentTarget),
      restore: (event) => act(current, event, "Restore failed", async () => {
        const payload = await api(`${path()}/restore`, { method: "POST", body: JSON.stringify({}) });
        current.data.item = payload?.document || { ...current.data.item, archivedAt: undefined, archivedReason: undefined };
        onChanged("library");
        setNotice(current, "success", "Restored to the library.");
      }),
    };
  }

  function copyLink(label, url) {
    const copy = button(label, "secondary", async () => {
      try {
        await globalThis.navigator?.clipboard?.writeText(url);
        copy.textContent = "Copied";
      } catch {
        copy.textContent = "Copy failed";
      }
    });
    copy.className += " dk-button--sm";
    copy.dataset.signingCopyLink = "";
    return copy;
  }

  /** Say what a send or a reminder did: who was emailed, or the new links to hand over. */
  function reportDelivery(current, payload, before) {
    const contract = current.data.item;
    const urls = Object.entries(payload?.signingUrls || {});
    if (contract.linkOnly && urls.length) {
      const signers = orderedSigners(contract);
      const copies = urls.map(([role, url]) => copyLink(
        urls.length > 1 ? `Copy ${signerName(signers.find((signer) => signer.role === role))}’s link` : "Copy link", url,
      ));
      setNotice(current, "success", "New signing link created; the earlier one no longer works. No email was sent.", copies);
      return;
    }
    const deliveries = Object.values(payload?.emailDeliveries || {});
    const failed = deliveries.find((delivery) => delivery?.state && delivery.state !== "sent");
    const who = signerName(before);
    if (failed) setNotice(current, "danger", `The email to ${who} was not sent${failed.reason ? ` (${String(failed.reason).replace(/_/g, " ")})` : ""}. Try again.`);
    else setNotice(current, "success", `A new signing link was emailed to ${who}. The earlier link no longer works.`);
  }

  function showHistory(current, state) {
    const body = current.history.body;
    if (state.loading) {
      body.replaceChildren(el("p", "dk-muted", "Loading history…"));
    } else if (state.error) {
      const retry = button("Retry", "secondary", () => loadHistory(current));
      retry.className += " dk-button--sm";
      body.replaceChildren(el("p", "dk-muted", `History did not load: ${state.error}`), retry);
    } else if (!state.events.length) {
      body.replaceChildren(el("p", "dk-muted", "Nothing recorded yet."));
    } else {
      body.replaceChildren(historyList(documentRef, state.events, current.data.item));
    }
  }

  async function loadHistory(current) {
    showHistory(current, { loading: true });
    try {
      const payload = await contractsApi(`/${encodeURIComponent(current.id)}/audit`);
      current.history.loaded = true;
      showHistory(current, { events: Array.isArray(payload?.items) ? payload.items : [] });
    } catch (error) {
      current.history.loaded = false;
      showHistory(current, { error: error?.message || "the server did not answer" });
    }
  }

  function signingHistory(current) {
    if (!current.history) current.history = { body: el("div", "documents-history-body"), open: false, loaded: false };
    const memory = current.history;
    return {
      body: memory.body,
      open: memory.open,
      onToggle: (open) => {
        memory.open = open;
        if (open && !memory.loaded) loadHistory(current);
      },
    };
  }

  function signingHandlers(current) {
    const path = () => `/${encodeURIComponent(current.id)}`;
    const deliver = (verb, failed) => (event) => act(current, event, failed, async () => {
      const before = nextSigner(current.data.item);
      const payload = await contractsApi(`${path()}/${verb}`, { method: "POST", body: JSON.stringify({}) });
      if (payload?.contract) current.data.item = { ...payload.contract, parent: current.data.item.parent };
      if (current.history) current.history.loaded = false;
      onChanged("signing");
      reportDelivery(current, payload, before);
      if (current.history?.open) loadHistory(current);
    });
    return {
      send: deliver("send", "Sending failed"),
      remind: deliver("resend", "The reminder was not sent"),
      verify: (event) => act(current, event, "Verification failed", async () => {
        const payload = await contractsApi(`${path()}/verify`, { method: "POST", body: JSON.stringify({}) });
        if (payload?.intact) setNotice(current, "success", "The signed copy matches its recorded fingerprint.");
        else setNotice(current, "danger", "The signed copy no longer matches its recorded fingerprint.");
      }),
      saveToLibrary: (event) => act(current, event, "Filing failed", async () => {
        const payload = await api("/file-from-contract", { method: "POST", body: JSON.stringify({ contractId: current.id }) });
        current.filed = payload?.document || null;
        onChanged("library");
        setNotice(current, "success", payload?.reused ? "It was already in the library." : "Filed in the library.");
      }),
    };
  }

  function paint(current) {
    const { item, source } = current.data;
    const notice = noticeNode(current);
    if (current.kind === "document") {
      current.title.textContent = libraryTitle(item);
      current.body.replaceChildren(composeLibraryRecord(item, { documentRef, source, notice, on: libraryHandlers(current) }));
      return;
    }
    current.title.textContent = signingTitle(item);
    current.body.replaceChildren(composeSigningRecord(item, {
      documentRef, notice, filed: current.filed, history: signingHistory(current), on: signingHandlers(current),
    }));
  }

  /**
   * Open a record from its list. The record loads while the control that was
   * pressed is busy, then the dialog opens complete and the address names it.
   */
  async function open(kind, id, trigger) {
    const key = `${kind}:${id}`;
    if (opening === key || (view && view.kind === kind && view.id === id)) return;
    opening = key;
    trigger?.setAttribute?.("aria-busy", "true");
    const current = shell(kind, id);
    current.inPlace = true;
    let failure = null;
    try {
      current.data = await load(kind, id);
    } catch (error) {
      failure = error;
    }
    trigger?.removeAttribute?.("aria-busy");
    if (opening !== key) return;
    opening = "";
    closeSilently();
    view = current;
    navigateCanonicalWorkspace(KINDS[kind].path, paramsWith(kind, id), { render: false });
    if (failure) showLoadFailure(current, failure);
    else paint(current);
    present(current);
  }

  /** Bring the dialog in line with the address: called on every render of the Documents area. */
  function sync() {
    if (view && (view.dialog.isConnected === false || !view.dialog.open)) view = null;
    const target = routeTarget();
    if (!target) {
      closeSilently();
      restoreFocus();
      return;
    }
    returnFocusTo = null;
    if (view && view.kind === target.kind && view.id === target.id) return;
    if (opening === `${target.kind}:${target.id}`) return;
    opening = "";
    closeSilently();
    const current = shell(target.kind, target.id);
    view = current;
    present(current);
    fill(current);
  }

  // Back or Forward to another area: the record's dialog does not stay over it.
  windowRef?.addEventListener?.("popstate", () => {
    if (view && !String(windowRef.location?.pathname || "").startsWith("/documents")) closeSilently();
  });

  return { open, sync };
}
