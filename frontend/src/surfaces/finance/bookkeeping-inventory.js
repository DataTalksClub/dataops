// Inventory: physical purchases derived from bookkeeping invoices, so the
// balance shows what hardware, phones, audio and furniture the company owns.
// The view is a list of item rows over /api/bookkeeping/inventory (one column
// on a phone, a grid on a desktop); new physical purchases
// land automatically, and "Add" records an item for a picked invoice. Every
// item links back to the invoice it came from: an item on its own allocation
// row opens exactly that row's PDF, with the shared payment (all its invoices
// and evidence) one quiet link away. Returns, sales and
// decommissioning write exit records so items leaving the balance are
// documented too.
import { html } from "./shared.js";
import { formatAmount } from "./bookkeeping-format.js";

export const INVENTORY_TYPES = ["computer", "phone", "audio", "furniture", "accessory", "other"];
const EXIT_KINDS = ["sold", "decommissioned", "returned"];
const EXIT_LABELS = { sold: "sold", decommissioned: "decommissioned", returned: "returned" };
const USAGES = ["active", "idle"];

export function createBookkeepingInventory({ surface, api, escapeHtml, safeAction, setStatus, todayIsoDate, openTransaction, openDocument }) {
  const host = surface.querySelector("[data-inventory]");
  let items = [];
  // The in-row exit form (return / sale / decommission) and the in-row
  // picture form: one item records one of them at a time.
  let exitForm = null;
  let imageForm = null;
  // Rows whose Details disclosure the operator opened; a re-render keeps them open.
  const openDetails = new Set();

  const today = () => todayIsoDate?.() || new Date().toISOString().slice(0, 10);
  const eurValue = (item) => {
    if (item.amountEur) return Number(item.amountEur);
    if (item.amount && String(item.currency || "").toUpperCase() === "EUR") return Number(item.amount);
    return null;
  };
  const amountText = (item) => eurValue(item) === null && item.amount
    ? `${item.amount} ${item.currency || ""}`.trim()
    : formatAmount(eurValue(item), "EUR");
  const sorted = () => [...items].sort((a, b) =>
    String(b.acquisitionDate || "").localeCompare(String(a.acquisitionDate || "")));
  const exitsOf = (item) => (Array.isArray(item.disposals) ? item.disposals : []);
  const imagesOf = (item) => (Array.isArray(item.images) ? item.images : []);

  // The state chip says what the item is right now. A paid item that has not
  // arrived is "Awaiting delivery", never "in use". Usage (active/idle) only
  // applies to items that are here.
  function chipMarkup(item) {
    if (item.status === "awaiting-delivery")
      return html`<span class="dk-badge dk-badge--warning bk-inv-chip" data-inv-chip="awaiting-delivery">Awaiting delivery</span>`;
    if (item.status === "disposed")
      return html`<span class="dk-badge dk-badge--danger bk-inv-chip">disposed${item.disposedDate ? html` · ${escapeHtml(item.disposedDate)}` : ""}</span>`;
    if (item.status === "returned")
      return html`<span class="dk-badge bk-inv-chip">returned${item.returnedDate ? html` · ${escapeHtml(item.returnedDate)}` : ""}</span>`;
    return html`<span class="dk-badge dk-badge--success bk-inv-chip">${(item.usage || "active") === "idle" ? "Idle" : "In use"}</span>`;
  }

  // Everything that edits an item sits behind one Details disclosure so the
  // row itself reads: name, amount, state, date, invoice.
  function detailsMarkup(item) {
    const here = item.status === "in-use";
    const open = openDetails.has(item.id) || exitForm?.itemId === item.id || imageForm?.itemId === item.id;
    const exited = item.status === "disposed" || item.status === "returned";
    return html`<details class="bk-inv-more" data-inv-details="${escapeHtml(item.id)}"${open ? " open" : ""}>
      <summary>Details</summary>
      <div class="bk-inv-fields">
        <label>Type
          <select class="bk-inline-select" data-inv-field="type" aria-label="Type of ${escapeHtml(item.name)}">
            ${INVENTORY_TYPES.map((type) => html`<option value="${type}"${type === item.type ? " selected" : ""}>${type}</option>`).join("")}
          </select>
        </label>
        ${here ? html`<label>Usage
          <select class="bk-inline-select bk-inv-usage" data-inv-field="usage" aria-label="Is ${escapeHtml(item.name)} actively used?">
            ${USAGES.map((usage) => html`<option value="${usage}"${usage === (item.usage || "active") ? " selected" : ""}>
              ${usage === "active" ? "actively used" : "idle"}</option>`).join("")}
          </select></label>` : ""}
        <label class="bk-inv-notes">Note
          <input class="dk-input bk-inv-note" data-inv-field="notes" value="${escapeHtml(item.notes || "")}"
            placeholder="Note…" aria-label="Note for ${escapeHtml(item.name)}" />
        </label>
      </div>
      <div class="bk-inv-actions">
        <button type="button" class="dk-button dk-button--sm dk-button--secondary bk-inv-picture" data-inv-image-add="${escapeHtml(item.id)}"
          title="Attach a picture of ${escapeHtml(item.name)} (a photo or a shop product image)"
          aria-label="Add a picture of ${escapeHtml(item.name)}">Add picture…</button>
        ${exited ? "" : html`<button type="button" class="dk-button dk-button--sm dk-button--secondary bk-inv-dispose"
          data-inv-dispose="${escapeHtml(item.id)}" data-inv-kind="returned"
          title="Record returning ${escapeHtml(item.name)} to the vendor">Return…</button>
        <button type="button" class="dk-button dk-button--sm dk-button--secondary bk-inv-dispose"
          data-inv-dispose="${escapeHtml(item.id)}" data-inv-kind="sold"
          title="Record selling or decommissioning ${escapeHtml(item.name)}">Dispose…</button>`}
      </div>
    </details>`;
  }

  // Exit records, the exit form and the pictures live INSIDE the item cell,
  // under the provenance line — as rows of their own they would need a
  // colspan over the fixed columns, which Chromium sizes to the one auto
  // column instead of the span.
  function exitsMarkup(item) {
    const records = exitsOf(item);
    if (!records.length) return "";
    return html`<span class="bk-inv-extras bk-inv-disposals">
      ${records.map((record) => html`<span class="bk-inv-disposal">
          <strong>${EXIT_LABELS[record.kind] || escapeHtml(String(record.kind))}</strong> ${escapeHtml(String(record.date))}
          ${record.proceeds ? html` · proceeds ${formatAmount(String(record.proceeds), String(record.currency || "EUR"))}` : ""}
          ${record.notes ? html` · ${escapeHtml(String(record.notes))}` : ""}
          <button type="button" class="dk-icon-button bk-inv-disposal-remove" data-inv-disposal-remove="${escapeHtml(String(record.id))}"
            title="Remove this exit record" aria-label="Remove the ${escapeHtml(String(record.kind))} record">✕</button>
        </span>`).join("")}
    </span>`;
  }

  function imageFormMarkup(item) {
    if (imageForm?.itemId !== item.id) return "";
    return html`<span class="bk-inv-image-form">
        <label>URL
          <input class="dk-input bk-inv-image-url" data-inv-image="url" value="${escapeHtml(imageForm.url || "")}"
            placeholder="https://… photo or product image" aria-label="Picture URL for ${escapeHtml(item.name)}" />
        </label>
        <label>Caption <input class="dk-input" data-inv-image="caption" value="${escapeHtml(imageForm.caption || "")}"
            placeholder="optional" aria-label="Picture caption" /></label>
        <button type="button" class="dk-button dk-button--sm dk-button--primary" data-inv-image-save>Attach</button>
        <button type="button" class="dk-button dk-button--sm dk-button--secondary" data-inv-image-cancel>Cancel</button>
      </span>`;
  }

  function imagesMarkup(item) {
    const images = imagesOf(item);
    if (!images.length && imageForm?.itemId !== item.id) return "";
    return html`<span class="bk-inv-extras bk-inv-images">
      ${images.map((image) => html`<span class="bk-inv-image">
          <img class="bk-inv-thumb" src="${escapeHtml(String(image.url))}" loading="lazy" referrerpolicy="no-referrer"
            alt="${escapeHtml(String(image.caption || item.name))}" />
          ${image.caption ? html`<span class="bk-inv-image-caption">${escapeHtml(String(image.caption))}</span>` : ""}
          <button type="button" class="dk-icon-button bk-inv-image-remove" data-inv-image-remove="${escapeHtml(String(image.url))}"
            title="Remove this picture" aria-label="Remove a picture of ${escapeHtml(item.name)}">✕</button>
        </span>`).join("")}
      ${imageFormMarkup(item)}
    </span>`;
  }

  function exitFormMarkup(item) {
    if (exitForm?.itemId !== item.id) return "";
    const sold = exitForm.kind === "sold";
    return html`<span class="bk-inv-extras bk-inv-dispose">
        <label>Kind
          <select class="bk-inline-select" data-inv-disposal="kind" aria-label="Exit kind">
            ${EXIT_KINDS.map((kind) => html`<option value="${kind}"${kind === exitForm.kind ? " selected" : ""}>${EXIT_LABELS[kind]}</option>`).join("")}
          </select>
        </label>
        <label>Date <input type="date" class="dk-input" data-inv-disposal="date" value="${escapeHtml(exitForm.date)}" aria-label="Exit date" /></label>
        ${sold ? html`<label>Proceeds <input class="dk-input bk-inv-proceeds" data-inv-disposal="proceeds" value="${escapeHtml(exitForm.proceeds || "")}"
            inputmode="decimal" placeholder="0.00" aria-label="Sale proceeds in EUR" /></label>` : ""}
        <label>Note <input class="dk-input" data-inv-disposal="notes" value="${escapeHtml(exitForm.notes || "")}" placeholder="optional" aria-label="Exit note" /></label>
        <button type="button" class="dk-button dk-button--sm dk-button--primary" data-inv-disposal-save>Record</button>
        <button type="button" class="dk-button dk-button--sm dk-button--secondary" data-inv-disposal-cancel>Cancel</button>
      </span>`;
  }

  // The invoice action stays short: "Invoice" plus the invoice number when
  // known, never the item name or the bank's payment description. An item on
  // its own allocation row opens that row's PDF; the payment it shares with
  // other items (every invoice and audit document) is a separate quiet link.
  // Items without an allocated document open the payment, which lists their
  // invoice.
  function sourceMarkup(item) {
    const source = item.source;
    if (!source) return "";
    const when = escapeHtml(source.date || item.acquisitionDate || "");
    const paymentTitle = `Open the payment from ${when} with all its invoices and evidence`;
    if (!source.documentId)
      return html`<div class="bk-inv-links"><button type="button" class="bk-inv-link" data-inv-source="${escapeHtml(source.transactionId)}"
          title="${paymentTitle}" aria-label="Open the invoice for ${escapeHtml(item.name)}">Invoice</button></div>`;
    const number = source.invoiceNumber
      ? html` <span class="bk-inv-link__no">${escapeHtml(source.invoiceNumber)}</span>` : "";
    return html`<div class="bk-inv-links">
        <button type="button" class="bk-inv-link" data-inv-document="${escapeHtml(source.documentId)}"
          title="Open the invoice PDF${source.invoiceNumber ? ` ${escapeHtml(source.invoiceNumber)}` : ""}"
          aria-label="Open the invoice for ${escapeHtml(item.name)}">Invoice${number}</button>
        <button type="button" class="bk-inv-link bk-inv-link--quiet" data-inv-source="${escapeHtml(source.transactionId)}"
          title="${paymentTitle}" aria-label="Open the payment for ${escapeHtml(item.name)}">Payment</button>
      </div>`;
  }

  function rowMarkup(item) {
    const exited = item.status === "disposed" || item.status === "returned";
    const awaiting = item.status === "awaiting-delivery";
    const source = item.source;
    return html`<li class="bk-inv-row${exited ? " is-disposed" : ""}${awaiting ? " is-awaiting" : ""}${source ? " is-openable" : ""}" data-inv="${escapeHtml(item.id)}">
      <div class="bk-inv-head">
        <span class="bk-who__name">${escapeHtml(item.name)}</span>
        <span class="bk-inv-amount">${amountText(item)}</span>
      </div>
      <div class="bk-inv-sub">
        ${chipMarkup(item)}
        <span class="bk-inv-date">${awaiting ? "Paid " : ""}${escapeHtml(item.acquisitionDate || "")}</span>
        ${item.vendor ? html`<span class="bk-inv-vendor">${escapeHtml(item.vendor)}</span>` : ""}
      </div>
      ${sourceMarkup(item)}
      ${awaiting ? html`<div class="bk-inv-receive"><button type="button" class="dk-button dk-button--sm dk-button--secondary" data-inv-received="${escapeHtml(item.id)}"
          aria-label="Mark ${escapeHtml(item.name)} received">Mark received</button></div>` : ""}
      ${exitFormMarkup(item)}
      ${exitsMarkup(item)}
      ${imagesMarkup(item)}
      ${detailsMarkup(item)}
    </li>`;
  }

  function render() {
    const yearSelect = surface.querySelector("[data-inv-year]");
    const year = yearSelect?.value || "";
    const visible = sorted().filter((item) => !year || String(item.acquisitionDate || "").startsWith(year));
    const years = [...new Set(sorted().map((item) => String(item.acquisitionDate || "").slice(0, 4)).filter(Boolean))];
    // On balance is the in-use total; items still awaiting delivery are paid
    // for but not here, so they are reported on their own line instead.
    const onBalance = visible.filter((item) => item.status === "in-use");
    const total = onBalance.reduce((sum, item) => sum + (eurValue(item) || 0), 0);
    const pending = visible.filter((item) => item.status === "awaiting-delivery");
    const pendingTotal = pending.reduce((sum, item) => sum + (eurValue(item) || 0), 0);
    if (yearSelect) {
      const previous = yearSelect.value;
      yearSelect.innerHTML = ['<option value="">All years</option>',
        ...years.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`)].join("");
      yearSelect.value = years.includes(previous) ? previous : "";
    }
    if (!items.length) {
      host.innerHTML = html`<div class="dk-empty dk-empty--compact">
          <p class="dk-empty__title">No inventory yet</p>
          <p>Physical purchases land here automatically; use Add to record one from an invoice.</p>
        </div>`;
      return;
    }
    // Pending deliveries first, then everything else newest first.
    const ordered = [...pending, ...visible.filter((item) => item.status !== "awaiting-delivery")];
    host.innerHTML = html`<p class="bk-inv-total" data-inv-total aria-live="polite">
        ${visible.length === items.length ? `${items.length} items` : `${visible.length} of ${items.length} items`} ·
        on balance: ${formatAmount(total.toFixed(2), "EUR")}
      </p>
      ${pending.length ? html`<p class="bk-inv-pending" data-inv-pending>
        <strong>${pending.length} awaiting delivery</strong> · paid ${formatAmount(pendingTotal.toFixed(2), "EUR")}, not on balance until received
      </p>` : ""}
      <ul class="bk-inv-list">${ordered.map((item) => rowMarkup(item)).join("")}</ul>`;
  }

  async function save(id, body) {
    const saved = await api(`/inventory/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    });
    items = items.map((item) => (item.id === id ? saved : item));
    render();
    return saved;
  }

  const EXIT_MESSAGES = { sold: "Recorded the sale.", decommissioned: "Recorded the decommissioning.", returned: "Recorded the return." };

  function submitExit() {
    if (!exitForm) return;
    const form = exitForm;
    if (!form.date) {
      setStatus("Pick a date for the record.");
      return;
    }
    exitForm = null;
    safeAction(async () => {
      await save(form.itemId, { disposal: {
        kind: form.kind,
        date: form.date,
        proceeds: form.kind === "sold" ? String(form.proceeds || "").trim() : undefined,
        notes: String(form.notes || "").trim() || undefined,
      } });
      setStatus(EXIT_MESSAGES[form.kind] || "Recorded the exit.");
    }, "Could not record the exit");
  }

  function submitImage() {
    if (!imageForm) return;
    const form = imageForm;
    const url = String(form.url || "").trim();
    if (!/^https?:\/\/\S+$/.test(url)) {
      setStatus("Paste a picture link starting with http(s)://.");
      return;
    }
    imageForm = null;
    safeAction(async () => {
      await save(form.itemId, { addImage: {
        url,
        ...(String(form.caption || "").trim() ? { caption: String(form.caption).trim() } : {}),
      } });
      setStatus("Picture attached.");
    }, "Could not attach the picture");
  }

  host.addEventListener("change", (event) => {
    if (event.target.closest("[data-inv-year]")) {
      render();
      return;
    }
    const exitField = event.target.closest("[data-inv-disposal]");
    if (exitField) {
      // The kind decides whether proceeds apply; other form fields only
      // update the draft, they never re-render mid-typing.
      if (exitForm && exitField.dataset.invDisposal === "kind") {
        exitForm.kind = String(exitField.value || "sold");
        render();
      }
      return;
    }
    const field = event.target.closest("[data-inv-field]");
    if (!field) return;
    const row = field.closest("[data-inv]");
    const item = items.find((candidate) => candidate.id === row?.dataset.inv);
    if (!item) return;
    const value = String(field.value || "").trim();
    field.disabled = true;
    safeAction(async () => {
      if (field.dataset.invField === "type") await save(item.id, { type: value });
      else if (field.dataset.invField === "usage") await save(item.id, { usage: value || "active" });
      else if (field.dataset.invField === "notes") await save(item.id, { notes: value || null });
      field.disabled = false;
      setStatus("Inventory updated.");
    }, "Could not save the inventory change");
  });

  // The toggle event does not bubble; listen in the capture phase.
  host.addEventListener("toggle", (event) => {
    const details = event.target.closest?.("[data-inv-details]");
    if (!details) return;
    const id = details.dataset.invDetails;
    if (details.open) openDetails.add(id);
    else openDetails.delete(id);
  }, true);

  host.addEventListener("click", (event) => {
    const received = event.target.closest("[data-inv-received]");
    if (received) {
      const id = received.dataset.invReceived;
      safeAction(async () => {
        await save(id, { delivery: "received", receivedDate: today() });
        setStatus("Marked received; the item is now in use.");
      }, "Could not mark the item received");
      return;
    }
    const invoice = event.target.closest("[data-inv-document]");
    if (invoice) {
      openDocument?.(invoice.dataset.invDocument);
      return;
    }
    const source = event.target.closest("[data-inv-source]");
    if (source) {
      openTransaction?.(source.dataset.invSource);
      return;
    }
    const disposeButton = event.target.closest("[data-inv-dispose]");
    if (disposeButton) {
      imageForm = null;
      exitForm = {
        itemId: disposeButton.dataset.invDispose,
        kind: disposeButton.dataset.invKind === "returned" ? "returned" : "sold",
        date: today(),
        proceeds: "",
        notes: "",
      };
      render();
      return;
    }
    if (event.target.closest("[data-inv-disposal-cancel]")) {
      exitForm = null;
      render();
      return;
    }
    if (event.target.closest("[data-inv-disposal-save]")) {
      submitExit();
      return;
    }
    const removeDisposal = event.target.closest("[data-inv-disposal-remove]");
    if (removeDisposal) {
      const row = removeDisposal.closest("[data-inv]");
      const item = items.find((candidate) => candidate.id === row?.dataset.inv);
      if (!item) return;
      safeAction(async () => {
        await save(item.id, { removeDisposalId: removeDisposal.dataset.invDisposalRemove });
        setStatus("Exit record removed.");
      }, "Could not remove the exit record");
      return;
    }
    const imageAdd = event.target.closest("[data-inv-image-add]");
    if (imageAdd) {
      exitForm = null;
      imageForm = { itemId: imageAdd.dataset.invImageAdd, url: "", caption: "" };
      render();
      return;
    }
    if (event.target.closest("[data-inv-image-cancel]")) {
      imageForm = null;
      render();
      return;
    }
    if (event.target.closest("[data-inv-image-save]")) {
      submitImage();
      return;
    }
    const imageRemove = event.target.closest("[data-inv-image-remove]");
    if (imageRemove) {
      const row = imageRemove.closest("[data-inv]");
      const item = items.find((candidate) => candidate.id === row?.dataset.inv);
      if (!item) return;
      safeAction(async () => {
        await save(item.id, { removeImageUrl: imageRemove.dataset.invImageRemove });
        setStatus("Picture removed.");
      }, "Could not remove the picture");
      return;
    }
    // The record itself opens the invoice it was derived from; clicks
    // inside its controls (type select, note input, exit-form labels) stay
    // edits.
    if (event.target.closest("input, select, button, a, label, summary, details")) return;
    const row = event.target.closest("[data-inv]");
    const item = items.find((candidate) => candidate.id === row?.dataset.inv);
    if (!item?.source) return;
    openTransaction?.(item.source.transactionId);
  });

  host.addEventListener("input", (event) => {
    if (event.target.closest("[data-inv-year]")) render();
    const exitField = event.target.closest("[data-inv-disposal]");
    if (exitField && exitForm && exitField.dataset.invDisposal !== "kind")
      exitForm[exitField.dataset.invDisposal] = exitField.value;
    const imageField = event.target.closest("[data-inv-image]");
    if (imageField && imageForm)
      imageForm[imageField.dataset.invImage] = imageField.value;
  });

  async function load() {
    const result = await api("/inventory");
    items = result.items || [];
    render();
  }

  return {
    renderInventory: () => safeAction(load, "Could not load inventory"),
  };
}
