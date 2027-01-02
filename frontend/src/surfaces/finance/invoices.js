// Forwarded invoices. One invoice is a record page at
// /bookkeeping/invoices/<id> (mountInvoicePage): it reads its own record and
// shows it beside its PDF. Every invoice waiting for review is a plain list
// at /bookkeeping?view=invoices (mountInvoiceList); a row opens the page.
import { createDisclosureMemory, recordSkeletonMarkup } from "../../core/record.js";
import {
  INVOICE_LIST_PATH, invoiceFormValues, invoiceListMarkup, invoiceMissingFields, invoiceMoney,
  invoiceNextMarkup, invoicePath, invoiceReadinessMarkup, invoiceRecordMarkup, invoiceShortName, invoiceTitle,
  orderInvoiceQueue,
} from "./invoice-record.js";
import { askToConfirm } from "./record-confirm.js";
import {
  createDocumentColumn, createRecordReturn, DOCUMENT_COLUMN, mountRecordFrame, openInNewTab, plainClick,
  recordUnavailableMarkup, rememberRecordOrigin, takeRecordOrigin,
} from "./record-page.js";
import { financeSectionHead } from "./shared.js";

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
  const count = host.querySelector("[data-invoice-count]");
  const foot = host.querySelector("[data-invoice-foot]");
  let generation = 0;
  async function refresh() {
    const mine = ++generation;
    const current = () => mine === generation && host.isConnected !== false;
    count.textContent = "";
    list.innerHTML = '<p class="invoice-list__status" role="status">Loading invoices…</p>';
    foot.innerHTML = '<p class="invoice-list__status" role="status">Checking publication readiness…</p>';
    const queue = api().then((result) => {
      if (!current()) return;
      const items = result.items || [];
      list.innerHTML = invoiceListMarkup(items, escapeHtml);
      const waiting = items.filter((item) => item.status === "pending").length;
      count.textContent = items.length ? `${waiting} to review` : "";
      onInvoicesChanged?.(items);
    }, (error) => {
      if (!current()) return;
      list.innerHTML = `<div class="invoice-list__status" role="alert"><p>The invoices could not be loaded: ${
        escapeHtml(error?.message || "request failed")}</p></div>`;
    });
    const readiness = api("/readiness").then((result) => {
      if (current()) foot.innerHTML = invoiceReadinessMarkup(result, escapeHtml);
    }, (error) => {
      if (current()) foot.innerHTML = invoiceReadinessMarkup({ error: error?.message || "request failed" }, escapeHtml);
    });
    await Promise.all([queue, readiness]);
  }
  // A row is a link to the invoice's page; the page returns here.
  list.addEventListener("click", (event) => {
    if (event.target.closest("[data-review-invoice]") && plainClick(event)) rememberRecordOrigin(INVOICE_LIST_ORIGIN);
  });
  host.querySelector("[data-invoice-refresh]").addEventListener("click", () => void refresh());
  await refresh();
  return { refresh };
}

/** Renders the invoice page into `root` and keeps it current after each change. */
export async function mountInvoicePage(root, context, id) {
  const { request, workApiUrl, escapeHtml, setRouteTitle, navigateCanonicalWorkspace } = context;
  const documentRef = root.ownerDocument || globalThis.document;
  const historyRef = context.historyRef || globalThis.history;
  const api = (path = "", init = {}) =>
    request(workApiUrl(`/api/bookkeeping/invoices${path}`), { ...init, headers: { "content-type": "application/json" } });
  const json = (method, body) => ({ method, body: JSON.stringify(body) });
  const { page, say } = mountRecordFrame(root);
  const disclosures = createDisclosureMemory();
  const alive = () => root.isConnected !== false;
  const cameFrom = takeRecordOrigin(historyRef);
  const { origin, leave, replaceWith } = createRecordReturn({ cameFrom, historyRef, navigateCanonicalWorkspace });

  let selected = null;
  let items = [];
  let people = {};
  const pdf = createDocumentColumn({
    page, escapeHtml, alive,
    loadUrl: async () => (await api(`/${encodeURIComponent(selected.id)}/document`)).url,
  });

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
      documentHtml: DOCUMENT_COLUMN,
    };
  }

  function paintRecord(record, { focus = false } = {}) {
    selected = record;
    page.innerHTML = invoiceRecordMarkup(record, escapeHtml, recordOptions(record));
    setRouteTitle?.(invoiceTitle(record));
    if (focus) page.querySelector(".dk-record__title")?.focus?.({ preventScroll: true });
    pdf.watch(page.querySelector(".dk-record"));
  }

  const openOther = (otherId) => replaceWith(invoicePath(otherId));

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
    if (button.matches("[data-record-retry]")) return void load();
    if (button.matches("[data-record-back]")) {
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
    if (button.matches("[data-record-pdf-retry]")) return void pdf.show({ again: true });
    if (button.matches("[data-invoice-document]")) {
      return safe(async () => {
        openInNewTab(documentRef, (await api(`/${encodeURIComponent(selected.id)}/document`)).url);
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
    pdf.reset();
    page.innerHTML = recordSkeletonMarkup("Loading invoice");
    // One wave: the invoice, the others it may name (a possible duplicate,
    // the next one to review) and the accounts its history names.
    const [record, queue, users] = await Promise.allSettled([
      api(`/${encodeURIComponent(id)}`), api(), request(workApiUrl("/api/users")),
    ]);
    if (!alive()) return;
    if (record.status === "rejected") {
      const missing = record.reason?.status === 404;
      page.innerHTML = recordUnavailableMarkup({
        missing, origin, className: "invoice-record",
        title: missing ? "Invoice not found" : "Invoice unavailable",
        message: missing ? "No forwarded invoice exists at this address. It may have been removed."
          : `The invoice could not be loaded: ${record.reason?.message || "request failed"}`,
      }, escapeHtml);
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
