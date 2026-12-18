// Forwarded invoices. One invoice is a record page at
// /bookkeeping/invoices/<id> (mountInvoicePage): it reads its own record and
// shows it beside its PDF. Every invoice waiting for review is a plain list
// at /bookkeeping?view=invoices (mountInvoiceList); a row opens the page.
import { createDisclosureMemory, recordSkeletonMarkup } from "../../core/record.js";
import {
  INVOICE_DEFAULT_ORIGIN, INVOICE_LIST_PATH, invoiceFormValues, invoiceListMarkup, invoiceMissingFields, invoiceMoney,
  invoiceNextMarkup, invoicePath, invoiceReadinessMarkup, invoiceRecordMarkup, invoiceShortName, invoiceTitle,
  invoiceUnavailableMarkup, orderInvoiceQueue,
} from "./invoice-record.js";
import { askToConfirm } from "./record-confirm.js";
import { financeSectionHead } from "./shared.js";

const plainClick = (event) => !(event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

// Where an invoice was opened from. The opener leaves it here; the page
// moves it into its own history entry, so reload and Forward keep the way
// back, and the entry below is known to be the place to return to.
const ORIGIN_STATE = "invoiceOrigin";
let openedFrom = null;
/** Called by whatever opens an invoice page, just before it navigates. */
export function rememberInvoiceOrigin(origin) {
  openedFrom = origin ? { label: origin.label, href: origin.href } : null;
}
// What the place returned to should say once: "Verified and published: …".
let leftNotice = "";
/** The one line an invoice left for the page it returned to, read once. */
export function takeInvoiceNotice() {
  const notice = leftNotice;
  leftNotice = "";
  return notice;
}

// How far the place an invoice was opened from was scrolled, kept in that
// place's history entry and put back when Back returns to it.
const SCROLL_STATE = "invoiceOriginScroll";
export function createScrollMemory(element, historyRef) {
  // Whatever scrolls `element` (its own box or the page around it) is the
  // ancestor that is scrolled; it is found again by how far up it sits.
  const ancestor = (depth) => {
    let node = element;
    for (let step = 0; step < depth && node; step += 1) node = node.parentElement;
    return node;
  };
  return {
    keep() {
      if (!historyRef?.replaceState) return;
      for (let node = element, depth = 0; node; node = node.parentElement, depth += 1) {
        if (node.scrollTop > 0) {
          historyRef.replaceState({ ...historyRef.state, [SCROLL_STATE]: { top: node.scrollTop, depth } }, "");
          return;
        }
      }
    },
    restore() {
      const kept = historyRef?.state?.[SCROLL_STATE];
      if (!kept?.top) return;
      const { [SCROLL_STATE]: _used, ...rest } = historyRef.state;
      historyRef.replaceState(rest, "");
      const reach = () => {
        const box = ancestor(kept.depth);
        if (box) box.scrollTop = kept.top;
        return Boolean(box) && box.scrollTop >= kept.top - 1;
      };
      if (reach() || typeof globalThis.setTimeout !== "function") return;
      // What sits under the table arrives a moment later and makes the page
      // long enough: keep trying briefly, unless the person scrolls first.
      const until = Date.now() + 2000;
      let stopped = false;
      const stop = () => { stopped = true; };
      for (const name of ["wheel", "touchstart", "keydown"]) globalThis.addEventListener?.(name, stop, { once: true, passive: true });
      const again = () => {
        if (stopped || element.isConnected === false || reach() || Date.now() > until) return;
        globalThis.setTimeout(again, 50);
      };
      globalThis.setTimeout(again, 50);
    },
  };
}

export const INVOICE_LIST_ORIGIN = Object.freeze({ label: "Forwarded invoices", href: INVOICE_LIST_PATH });

/** The plain list of every forwarded invoice, the ones to review first. */
export async function mountInvoiceList(host, context, { onInvoicesChanged } = {}) {
  const { request, workApiUrl, escapeHtml } = context;
  const api = (path = "") => request(workApiUrl(`/api/bookkeeping/invoices${path}`));
  host.innerHTML = `${financeSectionHead({
      id: "invoice-review-heading",
      title: "Forwarded invoices",
      create: '<button type="button" class="dk-button dk-button--secondary dk-button--sm" data-invoice-refresh>Refresh</button>',
      meta: '<p class="invoice-list__count" data-invoice-count></p>',
    })}
    <div data-invoice-list><p class="invoice-list__status" role="status">Loading invoices…</p></div>
    <div class="invoice-list__foot" data-invoice-foot></div>`;
  const list = host.querySelector("[data-invoice-list]");
  async function refresh() {
    const [queue, readiness] = await Promise.allSettled([api(), api("/readiness")]);
    if (host.isConnected === false) return;
    if (queue.status === "fulfilled") {
      const items = queue.value.items || [];
      list.innerHTML = invoiceListMarkup(items, escapeHtml);
      const waiting = items.filter((item) => item.status === "pending").length;
      host.querySelector("[data-invoice-count]").textContent = items.length ? `${waiting} to review` : "";
      onInvoicesChanged?.(items);
    } else {
      list.innerHTML = `<div class="invoice-list__status" role="alert"><p>The invoices could not be loaded: ${
        escapeHtml(queue.reason.message)}</p></div>`;
    }
    host.querySelector("[data-invoice-foot]").innerHTML = invoiceReadinessMarkup(
      readiness.status === "fulfilled" ? readiness.value : { error: readiness.reason.message },
      escapeHtml,
    );
  }
  // A row is a link to the invoice's page; the page returns here.
  list.addEventListener("click", (event) => {
    if (event.target.closest("[data-review-invoice]") && plainClick(event)) rememberInvoiceOrigin(INVOICE_LIST_ORIGIN);
  });
  host.querySelector("[data-invoice-refresh]").addEventListener("click", () => void refresh());
  await refresh();
  return { refresh };
}

const pdfStateMarkup = (text, retry = false) => `<div class="invoice-document__state"><p role="${retry ? "alert" : "status"}">${text}</p>${
  retry ? '<button type="button" class="dk-button dk-button--secondary dk-button--sm" data-invoice-pdf-retry>Retry</button>' : ""}</div>`;

/** Renders the invoice page into `root` and keeps it current after each change. */
export async function mountInvoicePage(root, context, id) {
  const { request, workApiUrl, escapeHtml, setRouteTitle, navigateCanonicalWorkspace } = context;
  const documentRef = root.ownerDocument || globalThis.document;
  const historyRef = context.historyRef || globalThis.history;
  const api = (path = "", init = {}) =>
    request(workApiUrl(`/api/bookkeeping/invoices${path}`), { ...init, headers: { "content-type": "application/json" } });
  const json = (method, body) => ({ method, body: JSON.stringify(body) });
  root.innerHTML = `<p class="dk-callout invoice-page__notice" aria-live="polite" data-invoice-status hidden></p>
    <div data-invoice-page></div>`;
  const page = root.querySelector("[data-invoice-page]");
  const status = root.querySelector("[data-invoice-status]");
  const disclosures = createDisclosureMemory();
  const alive = () => root.isConnected !== false;

  // The way back: what the opener left, kept in this history entry.
  if (openedFrom && historyRef?.replaceState) {
    historyRef.replaceState({ ...historyRef.state, [ORIGIN_STATE]: openedFrom }, "");
  }
  openedFrom = null;
  const cameFrom = historyRef?.state?.[ORIGIN_STATE] || null;
  const origin = cameFrom || INVOICE_DEFAULT_ORIGIN;

  let selected = null;
  let items = [];
  let people = {};
  let pdf = { state: "idle", url: "" };

  function say(text = "", tone = "") {
    status.textContent = text;
    status.hidden = !text;
    status.className = `dk-callout${tone ? ` dk-callout--${tone}` : ""} invoice-page__notice`;
    if (tone === "danger") status.setAttribute("role", "alert"); else status.removeAttribute("role");
  }
  async function safe(action) {
    try {
      await action();
    } catch (error) {
      if (alive()) say(`Needs attention: ${error.message}`, "danger");
    }
  }
  const form = () => page.querySelector("[data-invoice-fields]");
  const isDirty = () => form()?.dataset.dirty === "true";
  function recordOptions(record) {
    const others = orderInvoiceQueue(items).filter((item) => item.status === "pending" && item.id !== record.id);
    return {
      origin,
      people,
      siblings: Object.fromEntries(items.map((item) => [item.id, invoiceShortName(item)])),
      isOpen: (key, fallback) => disclosures.isOpen(record.id, key, fallback),
      nextId: others[0]?.id || "",
      more: others.length,
      documentHtml: '<div class="invoice-document" data-invoice-pdf></div>',
    };
  }

  // The PDF beside the values: read only when its column is shown.
  const pdfHost = () => page.querySelector("[data-invoice-pdf]");
  const pdfShown = () => {
    const host = pdfHost();
    return Boolean(host) && host.getClientRects?.().length > 0;
  };
  function paintPdf() {
    const host = pdfHost();
    if (!host) return;
    if (pdf.state === "ready") {
      // The link is short-lived; the frame keeps the page it loaded.
      host.innerHTML = `<iframe class="invoice-document__frame" title="Invoice PDF" src="${escapeHtml(pdf.url)}#toolbar=0&amp;navpanes=0&amp;view=FitH"></iframe>`;
    } else if (pdf.state === "failed") {
      host.innerHTML = pdfStateMarkup("The PDF could not be shown here. Open PDF still works.", true);
    } else {
      host.innerHTML = pdfStateMarkup("Loading the PDF…");
    }
  }
  async function showPdf({ again = false } = {}) {
    if (!selected || !pdfShown()) return;
    if (pdf.state === "loading" || (pdf.state !== "idle" && !again)) return paintPdf();
    const recordId = selected.id;
    pdf = { state: "loading", url: "" };
    paintPdf();
    try {
      const result = await api(`/${encodeURIComponent(recordId)}/document`);
      pdf = { state: "ready", url: result.url };
    } catch {
      pdf = { state: "failed", url: "" };
    }
    if (alive() && selected?.id === recordId) paintPdf();
    return undefined;
  }
  const Observer = globalThis.ResizeObserver;
  const watcher = Observer ? new Observer(() => {
    if (!alive()) return watcher.disconnect();
    if (pdf.state === "idle") void showPdf();
    return undefined;
  }) : null;

  function paintRecord(record, { focus = false } = {}) {
    selected = record;
    page.innerHTML = invoiceRecordMarkup(record, escapeHtml, recordOptions(record));
    setRouteTitle?.(invoiceTitle(record));
    if (focus) page.querySelector(".dk-record__title")?.focus?.({ preventScroll: true });
    const article = page.querySelector(".dk-record");
    if (watcher && article) {
      watcher.disconnect();
      watcher.observe(article);
    }
    if (pdf.state === "idle") void showPdf(); else paintPdf();
  }

  // Back to where the invoice was opened from. Opened inside the app, that
  // place is the history entry below, so the month, its filters and the
  // scroll position come back with it; a direct address has no such entry.
  function leave(notice = "") {
    leftNotice = notice;
    if (cameFrom && historyRef?.back) return historyRef.back();
    return navigateCanonicalWorkspace?.(...routeOf(origin.href));
  }
  function routeOf(href) {
    const url = new URL(href, "http://local");
    return [url.pathname, Object.fromEntries(url.searchParams)];
  }
  // Another invoice (a possible duplicate, the next one to review) takes
  // this page's place, so the way back still leads to where this began.
  function openOther(otherId) {
    rememberInvoiceOrigin(cameFrom);
    return navigateCanonicalWorkspace?.(invoicePath(otherId), {}, { history: "replace" });
  }

  // While values are edited the Next band follows them: how many are still
  // missing, and that verifying will save first.
  function followEdits() {
    const current = form();
    if (!current || !selected) return;
    current.dataset.dirty = "true";
    const values = invoiceFormValues(current);
    const missing = invoiceMissingFields(values);
    page.querySelector("[data-invoice-next]").outerHTML = invoiceNextMarkup(selected, { ...recordOptions(selected), missing, dirty: true });
    current.querySelectorAll("[data-invoice-needed]").forEach((marker) => {
      marker.hidden = !missing.includes(marker.dataset.invoiceNeeded);
    });
    current.querySelectorAll("[data-invoice-not-found]").forEach((hint) => {
      const name = hint.dataset.invoiceNotFound;
      hint.hidden = missing.includes(name) || String(values[name] ?? "").trim() !== "";
    });
    page.querySelector("[data-invoice-save]").disabled = false;
    page.querySelector("[data-invoice-unsaved]").hidden = false;
  }
  function goToField(name) {
    const control = form()?.elements?.[name];
    if (!control) return;
    const row = control.closest("details");
    if (row) row.open = true;
    control.scrollIntoView?.({ block: "center" });
    control.focus({ preventScroll: true });
  }
  const finished = (record) => `${record.status === "rejected" ? "Rejected" : "Verified and published"}: ${
    [invoiceTitle(record), invoiceMoney(record.fields?.amount, record.fields?.currency)].filter(Boolean).join(", ")}.`;
  async function act(run, done) {
    const record = selected;
    await safe(async () => {
      const result = await run(record);
      if (!alive()) return;
      items = items.map((item) => (item.id === result.id ? result : item));
      // A finished invoice has nothing more to show: back to where it was opened from.
      const closed = result.status === "rejected" || (result.status === "confirmed" && result.publicationStatus === "complete");
      if (record.status === "pending" && closed) return void leave(finished(result));
      paintRecord(result);
      say(...(done?.(result) || [""]));
    });
  }
  const notPublished = ["Verified, but publication did not finish. See the Next step.", "warning"];
  const save = (verified) => act(
    (record) => api(`/${encodeURIComponent(record.id)}`, json("PUT", {
      revision: record.revision, fields: invoiceFormValues(form()), ...(verified ? { verified: true } : {}),
    })),
    (result) => (result.status === "confirmed" ? notPublished : [""]),
  );
  const post = (action, done) => act(
    (record) => api(`/${encodeURIComponent(record.id)}/${action}`, json("POST", { revision: record.revision })),
    done,
  );

  page.addEventListener("input", (event) => {
    if (event.target.closest("[data-invoice-fields]")) followEdits();
  });
  page.addEventListener("submit", (event) => {
    if (!event.target.closest("[data-invoice-fields]")) return;
    event.preventDefault();
    void save(false);
  });
  // A disclosure a person opened stays open when the record is repainted.
  page.addEventListener("toggle", (event) => {
    const key = event.target?.dataset?.invoiceSection;
    if (key && selected) disclosures.set(selected.id, key, Boolean(event.target.open));
  }, true);
  page.addEventListener("click", async (event) => {
    const button = event.target.closest("button, a");
    if (!button) return undefined;
    if (button.matches("[data-invoice-retry]")) return void load();
    if (button.matches("[data-invoice-back]")) {
      if (!plainClick(event)) return undefined;
      event.preventDefault();
      return void leave();
    }
    if (!selected) return undefined;
    if (button.dataset.invoiceOpen) {
      if (!plainClick(event)) return undefined;
      event.preventDefault();
      return void openOther(button.dataset.invoiceOpen);
    }
    if (button.dataset.invoiceGo) return goToField(button.dataset.invoiceGo);
    if (button.matches("[data-invoice-pdf-retry]")) return void showPdf({ again: true });
    if (button.matches("[data-invoice-document]")) {
      return safe(async () => {
        const result = await api(`/${encodeURIComponent(selected.id)}/document`);
        const link = documentRef.createElement("a");
        link.href = result.url;
        link.target = "_blank";
        link.rel = "noopener";
        link.click();
      });
    }
    if (button.matches("[data-invoice-copy-checksum]")) {
      try {
        await globalThis.navigator?.clipboard?.writeText(selected.source.checksum);
        button.textContent = "Copied";
      } catch {
        button.textContent = "Copy failed";
      }
      return undefined;
    }
    if (button.matches("[data-invoice-verify]")) {
      button.disabled = true;
      return isDirty() ? save(true) : post("verify", () => notPublished);
    }
    if (button.matches("[data-invoice-reject]")) {
      const confirmed = await askToConfirm({
        documentRef,
        title: "Reject this invoice?",
        message: `${invoiceShortName(selected)} will be marked rejected and never published. A rejected invoice cannot be reviewed again.`,
        confirmLabel: "Reject invoice",
        cancelLabel: "Keep invoice",
      });
      return confirmed ? post("reject") : undefined;
    }
    const action = button.dataset.invoiceAction;
    if (action === "retry") {
      button.disabled = true;
      return post("retry", (result) => (result.publicationStatus === "complete" ? [""] : ["Publication is still not complete.", "warning"]));
    }
    if (action === "reextract") {
      return post("reextract", () => ["The values were read from the PDF again. Check them before verifying.", "info"]);
    }
    return undefined;
  });

  async function load() {
    say();
    selected = null;
    pdf = { state: "idle", url: "" };
    page.innerHTML = recordSkeletonMarkup("Loading invoice");
    // One wave: the invoice, the others it may name (a possible duplicate,
    // the next one to review) and the accounts its history names.
    const [record, queue, users] = await Promise.allSettled([
      api(`/${encodeURIComponent(id)}`), api(), request(workApiUrl("/api/users")),
    ]);
    if (!alive()) return;
    if (record.status === "rejected") {
      const missing = record.reason?.status === 404;
      page.innerHTML = invoiceUnavailableMarkup({ missing, error: record.reason?.message || "request failed", origin }, escapeHtml);
      setRouteTitle?.(missing ? "Invoice not found" : "Invoice unavailable");
      return;
    }
    items = queue.status === "fulfilled" ? queue.value.items || [] : [];
    if (users.status === "fulfilled") {
      people = Object.fromEntries((users.value?.users || []).map((user) => [user.id, user.name || user.email]));
    }
    paintRecord(record.value, { focus: true });
  }
  await load();
}
