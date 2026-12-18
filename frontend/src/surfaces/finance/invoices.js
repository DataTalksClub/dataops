// The forwarded-invoice review queue (Bookkeeping → Forwarded invoices): a
// list–detail split. The list holds every invoice, the ones to review first;
// the pane shows the selected one as a record (invoice-record.js). The
// selection lives in the address (?view=invoices&invoice=<id>), which the
// bookkeeping surface owns: a row asks it to open an invoice through
// `onSelectInvoice`.
import { createDisclosureMemory, recordSkeletonMarkup } from "../../core/record.js";
import { SPLIT_BACK_ICON } from "../split-back-icon.js";
import {
  invoiceFormValues, invoiceMissingFields, invoiceNextMarkup, invoiceQueueMarkup, invoiceReadinessMarkup,
  invoiceRecordMarkup, invoiceShortName, invoiceTitle, orderInvoiceQueue,
} from "./invoice-record.js";
import { askToConfirm } from "./record-confirm.js";

export function invoiceReviewShellMarkup() {
  return `<header class="dk-page-header invoice-queue__header">
      <div class="dk-page-header__main">
        <h1 class="dk-page-header__title" id="invoice-review-heading">Forwarded invoices</h1>
        <p class="dk-page-header__subtitle">Check each invoice against its PDF. Verified invoices publish automatically.</p>
      </div>
    </header>
    <p class="dk-callout invoice-queue__notice" aria-live="polite" data-invoice-status hidden></p>
    <div class="dk-split invoice-split" data-dk-split="forwarded-invoices" data-view="list">
      <section class="dk-split__list" aria-label="Forwarded invoices">
        <header class="dk-split__head">
          <h2 class="dk-split__title">Invoices</h2>
          <span class="dk-split__count" data-invoice-count></span>
          <button type="button" class="dk-button dk-button--secondary dk-button--sm" data-invoice-refresh>Refresh</button>
        </header>
        <div class="dk-split__scroll" data-invoice-list><p class="invoice-queue__loading" role="status">Loading invoices…</p></div>
        <div class="dk-split__foot" data-invoice-foot></div>
      </section>
      <section class="dk-split__detail" aria-label="Selected invoice" data-invoice-detail></section>
    </div>`;
}

function paneMarkup({ title, bodyHtml = "", emptyTitle = "" }, escapeHtml) {
  const back = `<a class="dk-split__back" href="/bookkeeping?view=invoices" aria-label="Back to Invoices" data-invoice-back>${SPLIT_BACK_ICON}Invoices</a>`;
  if (emptyTitle) {
    return `<header class="dk-split__head"><h2 class="dk-split__title">Invoice</h2></header>
      <div class="dk-split__empty"><div class="dk-empty"><p class="dk-empty__title">${escapeHtml(emptyTitle)}</p></div></div>`;
  }
  return `<header class="dk-split__head">${back}<h2 class="dk-split__title">${escapeHtml(title)}</h2></header>
    <div class="dk-split__scroll">${bodyHtml}</div>`;
}

/** Mark the open invoice's row, so the pane can be matched to its row. */
export function markOpenInvoiceRow(list, record) {
  list.querySelectorAll("[data-review-invoice]").forEach((row) => {
    if (record && row.dataset.reviewInvoice === record.id) row.setAttribute("aria-current", "true");
    else row.removeAttribute("aria-current");
  });
}

const plainClick = (event) => !(event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

export async function mountInvoiceReview(host, context, options = {}) {
  const { request, workApiUrl, escapeHtml } = context;
  const { onInvoicesChanged, onSelectInvoice } = options;
  const documentRef = host.ownerDocument || globalThis.document;
  const api = (path = "", init = {}) =>
    request(workApiUrl(`/api/bookkeeping/invoices${path}`), {
      ...init,
      headers: { "content-type": "application/json" },
    });
  const json = (method, body) => ({ method, body: JSON.stringify(body) });
  host.innerHTML = invoiceReviewShellMarkup();
  const split = host.querySelector(".invoice-split");
  const status = host.querySelector("[data-invoice-status]");
  const list = host.querySelector("[data-invoice-list]");
  const detail = host.querySelector("[data-invoice-detail]");
  const disclosures = createDisclosureMemory();
  let items = [];
  let people = {};
  let selected;
  let openGeneration = 0;

  function say(text = "", tone = "") {
    status.textContent = text;
    status.hidden = !text;
    status.className = `dk-callout${tone ? ` dk-callout--${tone}` : ""} invoice-queue__notice`;
    if (tone === "danger") status.setAttribute("role", "alert"); else status.removeAttribute("role");
  }
  async function safe(action) {
    try {
      await action();
    } catch (error) {
      say(`Needs attention: ${error.message}`, "danger");
    }
  }
  const form = () => detail.querySelector("[data-invoice-fields]");
  const isDirty = () => form()?.dataset.dirty === "true";
  const waiting = () => orderInvoiceQueue(items).filter((item) => item.status === "pending");
  function recordOptions(record) {
    const others = waiting().filter((item) => item.id !== record.id);
    return {
      people,
      siblings: Object.fromEntries(items.map((item) => [item.id, invoiceShortName(item)])),
      isOpen: (key, fallback) => disclosures.isOpen(record.id, key, fallback),
      nextId: others[0]?.id || "",
      more: others.length,
    };
  }
  function paintList() {
    list.innerHTML = invoiceQueueMarkup(items, escapeHtml, { selectedId: selected?.id || "" });
    const pending = waiting().length;
    host.querySelector("[data-invoice-count]").textContent = items.length ? `${pending} to review` : "";
  }
  function paintEmpty() {
    detail.innerHTML = paneMarkup({ emptyTitle: "Select an invoice to review it" }, escapeHtml);
  }
  function paintRecord(record) {
    selected = record;
    detail.innerHTML = paneMarkup({
      title: invoiceTitle(record),
      bodyHtml: invoiceRecordMarkup(record, escapeHtml, recordOptions(record)),
    }, escapeHtml);
    markOpenInvoiceRow(list, selected);
  }
  // The list reads the queue; a changed record replaces its row without a second read.
  function keep(record) {
    items = items.some((item) => item.id === record.id)
      ? items.map((item) => (item.id === record.id ? record : item))
      : [...items, record];
    paintList();
    onInvoicesChanged?.(items);
  }
  async function refresh() {
    const [queue, readiness, users] = await Promise.allSettled([
      api(), api("/readiness"), request(workApiUrl("/api/users")),
    ]);
    if (users.status === "fulfilled") {
      people = Object.fromEntries((users.value?.users || []).map((user) => [user.id, user.name || user.email]));
    }
    if (queue.status === "fulfilled") {
      items = queue.value.items || [];
      paintList();
      onInvoicesChanged?.(items);
      // The open invoice names its duplicates and the next one from the queue.
      if (selected && !isDirty()) paintRecord(items.find((item) => item.id === selected.id) || selected);
    } else {
      list.innerHTML = `<div class="invoice-queue__failed" role="alert"><p>The invoices could not be loaded: ${
        escapeHtml(queue.reason.message)}</p></div>`;
    }
    host.querySelector("[data-invoice-foot]").innerHTML = invoiceReadinessMarkup(
      readiness.status === "fulfilled" ? readiness.value : { error: readiness.reason.message },
      escapeHtml,
    );
  }

  // While values are edited the Next band follows them: what is still
  // missing, and that verifying will save first.
  function followEdits() {
    const current = form();
    if (!current || !selected) return;
    current.dataset.dirty = "true";
    const missing = invoiceMissingFields(invoiceFormValues(current));
    detail.querySelector("[data-invoice-next]").outerHTML = invoiceNextMarkup(selected, { ...recordOptions(selected), missing, dirty: true });
    current.querySelectorAll("[data-invoice-needed]").forEach((marker) => {
      marker.hidden = !missing.includes(marker.dataset.invoiceNeeded);
    });
    detail.querySelector("[data-invoice-save]").disabled = false;
    detail.querySelector("[data-invoice-unsaved]").hidden = false;
  }
  async function act(run, done) {
    const record = selected;
    await safe(async () => {
      const result = await run(record);
      if (selected?.id !== record.id) return keep(result);
      paintRecord(result);
      keep(result);
      say(...(done?.(result) || [""]));
    });
  }
  const save = (verified) => act(
    (record) => api(`/${encodeURIComponent(record.id)}`, json("PUT", {
      revision: record.revision, fields: invoiceFormValues(form()), ...(verified ? { verified: true } : {}),
    })),
    (result) => (result.status === "confirmed" && result.publicationStatus !== "complete"
      ? ["Verified, but publication did not finish. See the Next step.", "warning"]
      : [""]),
  );
  const post = (action, done) => act(
    (record) => api(`/${encodeURIComponent(record.id)}/${action}`, json("POST", { revision: record.revision })),
    done,
  );

  detail.addEventListener("input", (event) => {
    if (event.target.closest("[data-invoice-fields]")) followEdits();
  });
  detail.addEventListener("submit", (event) => {
    if (!event.target.closest("[data-invoice-fields]")) return;
    event.preventDefault();
    void save(false);
  });
  // A disclosure a person opened stays open when the record is repainted.
  detail.addEventListener("toggle", (event) => {
    const key = event.target?.dataset?.invoiceSection;
    if (key && selected) disclosures.set(selected.id, key, Boolean(event.target.open));
  }, true);
  detail.addEventListener("click", async (event) => {
    const target = event.target;
    const button = target.closest("button, a");
    if (!button || !selected) return;
    if (button.matches("[data-invoice-back]")) {
      if (!plainClick(event)) return;
      event.preventDefault();
      return select("");
    }
    if (button.dataset.invoiceOpen) {
      if (!plainClick(event)) return;
      event.preventDefault();
      return select(button.dataset.invoiceOpen);
    }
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
      return isDirty() ? save(true) : post("verify", (result) => (result.publicationStatus === "complete"
        ? [""] : ["Verified, but publication did not finish. See the Next step.", "warning"]));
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

  async function openRecord(id) {
    const generation = ++openGeneration;
    say();
    split.setAttribute("data-view", "detail");
    const known = items.find((item) => item.id === id);
    if (selected?.id !== id) {
      detail.innerHTML = paneMarkup({
        title: known ? invoiceTitle(known) : "Loading…",
        bodyHtml: recordSkeletonMarkup("Loading invoice"),
      }, escapeHtml);
    }
    try {
      const record = await api(`/${encodeURIComponent(id)}`);
      if (generation !== openGeneration) return true;
      paintRecord(record);
      globalThis.dakitSplit?.show(split, "detail");
      return true;
    } catch (error) {
      if (generation !== openGeneration) return true;
      selected = undefined;
      markOpenInvoiceRow(list, selected);
      const missing = error.status === 404;
      detail.innerHTML = paneMarkup({
        title: missing ? "Invoice not found" : "Invoice unavailable",
        bodyHtml: `<div class="invoice-record__unavailable"><p role="${missing ? "status" : "alert"}">${escapeHtml(missing
          ? "No forwarded invoice exists at this address. Pick one from the list."
          : `The invoice could not be loaded: ${error.message}`)}</p>
          <div><button type="button" class="dk-button dk-button--secondary" data-invoice-retry="${escapeHtml(id)}">Retry</button></div></div>`,
      }, escapeHtml);
      return false;
    }
  }
  detail.addEventListener("click", (event) => {
    const retry = event.target.closest("[data-invoice-retry]");
    if (retry) void openRecord(retry.dataset.invoiceRetry);
    const back = !selected && event.target.closest("[data-invoice-back]");
    if (back && plainClick(event)) {
      event.preventDefault();
      select("");
    }
  });
  function closeInvoice() {
    openGeneration += 1;
    selected = undefined;
    say();
    paintEmpty();
    markOpenInvoiceRow(list, selected);
    globalThis.dakitSplit?.show(split, "list");
    split.setAttribute("data-view", "list");
  }
  // A row, the way back and "Next invoice" change the address; the surface
  // that owns it answers by calling openInvoice or closeInvoice.
  function select(id) {
    if (onSelectInvoice) return onSelectInvoice(id);
    return id ? openRecord(id) : closeInvoice();
  }
  list.addEventListener("click", (event) => {
    const row = event.target.closest("[data-review-invoice]");
    if (!row || !plainClick(event)) return;
    event.preventDefault();
    select(row.dataset.reviewInvoice);
  });
  host
    .querySelector("[data-invoice-refresh]")
    .addEventListener("click", () => safe(refresh));
  paintEmpty();
  // The queue loads beside whatever invoice the address opens.
  const loaded = refresh();
  return { openInvoice: (id) => (id ? openRecord(id) : undefined), closeInvoice, refresh, loaded };
}
