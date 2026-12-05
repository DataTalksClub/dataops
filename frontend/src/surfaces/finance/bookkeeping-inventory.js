// Inventory: physical purchases derived from bookkeeping invoices, so the
// balance shows what hardware, phones, audio and furniture the company owns.
// The view is a list of item rows over /api/bookkeeping/inventory (one column
// at every width); new physical purchases land automatically, and "Add"
// records an item for a picked invoice. Every item links back to the invoice
// it came from: an item on its own allocation row opens exactly that row's
// PDF, with the shared payment (all its invoices and evidence) one quiet link
// away. Returns, sales and decommissioning write exit records so items
// leaving the balance are documented too.
import { html } from "./shared.js";
import { formatAmount } from "./bookkeeping-format.js";

export const INVENTORY_TYPES = ["computer", "phone", "audio", "furniture", "accessory", "other"];
const EXIT_KINDS = ["sold", "decommissioned", "returned"];
const EXIT_LABELS = { sold: "Sold", decommissioned: "Decommissioned", returned: "Returned" };
// The record's noun, for the questions and messages about removing it.
const EXIT_NOUNS = { sold: "sale", decommissioned: "decommissioning", returned: "return" };
const USAGES = ["active", "idle"];

const GROUPED = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function createBookkeepingInventory({ surface, api, escapeHtml, safeAction, setStatus, todayIsoDate, openTransaction, openDocument }) {
  const host = surface.querySelector("[data-inventory]");
  let items = [];
  // Why the last load failed; the list shows it until a Retry succeeds.
  let loadError = "";
  // The in-row exit form (return / sale / decommission) and the in-row
  // picture form: one item records one of them at a time.
  let exitForm = null;
  let imageForm = null;
  // A removal waiting for its answer: { itemId, kind: "image" | "disposal",
  // index }. One at a time, like the forms.
  let confirmRemove = null;
  // Rows whose Details disclosure the operator opened; a re-render keeps them open.
  const openDetails = new Set();
  // The one item whose Details is in Edit mode; everything else reads.
  let editingId = "";

  const today = () => todayIsoDate?.() || new Date().toISOString().slice(0, 10);
  // The item's EUR value as a number, or null when it has none (paid in
  // another currency with no conversion recorded).
  const eurValue = (item) => {
    const raw = item.amountEur || (String(item.currency || "").toUpperCase() === "EUR" ? item.amount : 0);
    const value = Number(raw);
    return raw && Number.isFinite(value) ? value : null;
  };
  // An item paid in another currency that has no EUR value keeps its own
  // currency: it cannot join the EUR total, so it is listed beside it and
  // never counted as zero.
  const foreignAmount = (item) => {
    const amount = Number(item.amount);
    if (eurValue(item) !== null || !item.amount || !Number.isFinite(amount)) return null;
    return {
      currency: String(item.currency || "").trim().toUpperCase() || "currency not set",
      cents: Math.round(amount * 100),
    };
  };
  const foreignText = (cents, currency) => `${GROUPED.format(cents / 100)} ${currency}`;
  const amountText = (item) => {
    const other = foreignAmount(item);
    return other ? foreignText(other.cents, other.currency) : formatAmount(eurValue(item), "EUR");
  };
  // Sums a group of items: the EUR value of every item that has one, and the
  // original amounts of the rest grouped by currency.
  const sumItems = (group) => {
    let cents = 0;
    const foreign = new Map();
    for (const item of group) {
      const other = foreignAmount(item);
      if (other) foreign.set(other.currency, (foreign.get(other.currency) || 0) + other.cents);
      else cents += Math.round((eurValue(item) || 0) * 100);
    }
    return { cents, foreign };
  };
  // "€1,813.58", or "€1,813.58 + 3,899.00 USD (not converted to EUR)".
  const totalText = ({ cents, foreign }) => {
    const parts = [formatAmount((cents / 100).toFixed(2), "EUR")];
    for (const [currency, amount] of foreign) parts.push(foreignText(amount, currency));
    return parts.length > 1 ? `${parts.join(" + ")} (not converted to EUR)` : parts[0];
  };
  const sorted = () => [...items].sort((a, b) =>
    String(b.acquisitionDate || "").localeCompare(String(a.acquisitionDate || "")));
  const exitsOf = (item) => (Array.isArray(item.disposals) ? item.disposals : []);
  const imagesOf = (item) => (Array.isArray(item.images) ? item.images : []);

  // The state says what the item is right now. In use is the resting state
  // and says nothing; only the exceptions are marked. A paid item that has
  // not arrived is "Pending", never "in use". Both exits leave the balance, so
  // they share one tint.
  function chipMarkup(item) {
    if (item.status === "awaiting-delivery")
      return html`<span class="dk-badge dk-badge--warning bk-inv-chip" data-inv-chip="awaiting-delivery">Pending</span>`;
    if (item.status === "disposed")
      return html`<span class="dk-badge dk-badge--danger bk-inv-chip">Disposed${item.disposedDate ? html` · ${escapeHtml(item.disposedDate)}` : ""}</span>`;
    if (item.status === "returned")
      return html`<span class="dk-badge dk-badge--danger bk-inv-chip">Returned${item.returnedDate ? html` · ${escapeHtml(item.returnedDate)}` : ""}</span>`;
    return (item.usage || "active") === "idle" ? html`<span class="bk-inv-state">Idle</span>` : "";
  }

  const exitNoun = (record) => EXIT_NOUNS[record.kind] || String(record.kind);
  const exitDetails = (record) => [
    record.proceeds ? html` · proceeds ${formatAmount(String(record.proceeds), String(record.currency || "EUR"))}` : "",
    record.notes ? html` · ${escapeHtml(String(record.notes))}` : "",
  ].join("");
  // One exit record as a line: "Sold 2026-09-01 · proceeds €20.00 · note".
  const exitText = (record) => html`<strong>${EXIT_LABELS[record.kind] || escapeHtml(String(record.kind))}</strong> ${escapeHtml(String(record.date))}${exitDetails(record)}`;

  // Details opens read-only: the delivery note, pictures and exit history, one
  // primary action where one applies (Mark received), and two quiet links,
  // Payment and Edit. Everything that changes an item sits behind Edit.
  const receiveMarkup = (item) => (item.status === "awaiting-delivery"
    ? html`<button type="button" class="dk-button dk-button--secondary bk-inv-receive" data-inv-received="${escapeHtml(item.id)}"
        aria-label="Mark ${escapeHtml(item.name)} received">Mark received</button>` : "");
  // The shared payment (every invoice and audit document) is one quiet link
  // inside Details; the face carries only the item's own invoice.
  const paymentMarkup = (item) => (item.source?.documentId
    ? html`<button type="button" class="bk-inv-link bk-inv-link--quiet bk-inv-payment" data-inv-source="${escapeHtml(item.source.transactionId)}"
        title="Open the payment from ${escapeHtml(item.source.date || item.acquisitionDate || "")} with all its invoices and evidence"
        aria-label="Open the payment for ${escapeHtml(item.name)}">Payment</button>` : "");

  function detailsMarkup(item) {
    const editing = editingId === item.id || exitForm?.itemId === item.id || imageForm?.itemId === item.id
      || confirmRemove?.itemId === item.id;
    const open = editing || openDetails.has(item.id);
    return html`<details class="bk-inv-more" data-inv-details="${escapeHtml(item.id)}"${open ? " open" : ""}>
      <summary>Details</summary>
      ${editing ? editMarkup(item) : readMarkup(item)}
    </details>`;
  }

  function readMarkup(item) {
    return html`${item.notes ? html`<p class="bk-inv-note-text">${escapeHtml(item.notes)}</p>` : ""}
      ${removalMarkup(item, false)}
      <div class="bk-inv-actions">
        ${receiveMarkup(item)}
        <span class="bk-inv-quiet">
          ${paymentMarkup(item)}
          <button type="button" class="bk-inv-link bk-inv-link--quiet" data-inv-edit="${escapeHtml(item.id)}"
            aria-label="Edit ${escapeHtml(item.name)}">Edit</button>
        </span>
      </div>`;
  }

  function editMarkup(item) {
    const here = item.status === "in-use";
    return html`<div class="bk-inv-fields">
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
          <textarea class="dk-input bk-inv-note" rows="3" data-inv-field="notes"
            placeholder="Note…" aria-label="Note for ${escapeHtml(item.name)}">${escapeHtml(item.notes || "")}</textarea>
        </label>
      </div>
      <div class="bk-inv-actions">
        <button type="button" class="dk-button dk-button--secondary bk-inv-picture" data-inv-image-add="${escapeHtml(item.id)}"
          title="Attach a picture of ${escapeHtml(item.name)} (a photo or a shop product image)"
          aria-label="Add a picture of ${escapeHtml(item.name)}">Add picture…</button>
        ${here ? html`<button type="button" class="dk-button dk-button--secondary bk-inv-dispose"
          data-inv-dispose="${escapeHtml(item.id)}" data-inv-kind="returned"
          title="Record returning ${escapeHtml(item.name)} to the vendor">Return…</button>
        <button type="button" class="dk-button dk-button--secondary bk-inv-dispose"
          data-inv-dispose="${escapeHtml(item.id)}" data-inv-kind="sold"
          title="Record selling or decommissioning ${escapeHtml(item.name)}">Dispose…</button>` : ""}
        <button type="button" class="dk-button dk-button--primary bk-inv-done" data-inv-done>Done</button>
      </div>
      ${imageFormMarkup(item)}
      ${exitFormMarkup(item)}
      ${removalMarkup(item, true)}`;
  }

  // Pictures and exit records are read here, in Details, so the resting row
  // stays two lines; the controls that remove them sit beside them. "Remove" only asks. The
  // answer is a second, explicit tap, so no record disappears in one tap.
  function removalMarkup(item, editable) {
    const images = imagesOf(item);
    const records = exitsOf(item);
    if (!images.length && !records.length) return "";
    const asking = (kind, index) => confirmRemove?.itemId === item.id
      && confirmRemove.kind === kind && confirmRemove.index === index;
    const control = (kind, index, label, question) => (!editable ? "" : asking(kind, index)
      ? html`<span class="bk-inv-confirm" role="group" aria-label="${escapeHtml(question)}">
          <span class="bk-inv-confirm__question">${escapeHtml(question)}</span>
          <button type="button" class="dk-button dk-button--danger" data-inv-remove-yes>Remove</button>
          <button type="button" class="dk-button dk-button--secondary" data-inv-remove-keep>Keep</button>
        </span>`
      : html`<button type="button" class="dk-button dk-button--danger" data-inv-remove="${index}" data-inv-remove-kind="${kind}"
          aria-label="${escapeHtml(label)}">Remove</button>`);
    return html`<div class="bk-inv-manage">
        ${images.length ? html`<div class="bk-inv-manage__group">
          <span class="bk-inv-manage__label">Pictures</span>
          ${images.map((image, index) => html`<div class="bk-inv-manage__row">
            <img class="bk-inv-manage__thumb" src="${escapeHtml(String(image.url))}" loading="lazy" referrerpolicy="no-referrer"
              alt="${escapeHtml(String(image.caption || item.name))}" />
            <span class="bk-inv-manage__text">${escapeHtml(String(image.caption || image.url))}</span>
            ${control("image", index, `Remove picture ${index + 1}`, "Remove this picture?")}
          </div>`).join("")}
        </div>` : ""}
        ${records.length ? html`<div class="bk-inv-manage__group">
          <span class="bk-inv-manage__label">Exit records</span>
          ${records.map((record, index) => html`<div class="bk-inv-manage__row">
            <span class="bk-inv-manage__text">${exitText(record)}</span>
            ${control("disposal", index, `Remove the ${exitNoun(record)} record`, `Remove this ${exitNoun(record)} record?`)}
          </div>`).join("")}
        </div>` : ""}
      </div>`;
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
        <span class="bk-inv-actions">
          <button type="button" class="dk-button dk-button--primary" data-inv-image-save>Attach</button>
          <button type="button" class="dk-button dk-button--secondary" data-inv-image-cancel>Cancel</button>
        </span>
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
        <span class="bk-inv-actions">
          <button type="button" class="dk-button dk-button--primary" data-inv-disposal-save>Record</button>
          <button type="button" class="dk-button dk-button--secondary" data-inv-disposal-cancel>Cancel</button>
        </span>
      </span>`;
  }

  // The invoice action stays short: "Invoice" plus the invoice number when
  // known, never the item name or the bank's payment description. An item on
  // its own allocation row opens that row's PDF; the payment it shares with
  // other items lives in Details. Items without an allocated document open
  // the payment, which lists their invoice.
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
      </div>`;
  }

  function rowMarkup(item) {
    const exited = item.status === "disposed" || item.status === "returned";
    const awaiting = item.status === "awaiting-delivery";
    const source = item.source;
    // Every date says what it dates: the payment while the item is on its
    // way, the purchase once it is a record.
    const date = item.acquisitionDate ? escapeHtml(item.acquisitionDate) : "";
    return html`<li class="bk-inv-row${exited ? " is-disposed" : ""}${awaiting ? " is-awaiting" : ""}${source ? " is-openable" : ""}" data-inv="${escapeHtml(item.id)}">
      <div class="bk-inv-head">
        <span class="bk-who__name">${escapeHtml(item.name)}</span>
        <span class="bk-inv-amount">${amountText(item)}</span>
      </div>
      <div class="bk-inv-sub">
        ${chipMarkup(item)}
        ${date ? html`<span class="bk-inv-date"${awaiting ? ` title="Paid ${date}"` : ""}>${date}</span>` : ""}
        ${item.vendor ? html`<span class="bk-inv-vendor">${escapeHtml(item.vendor)}</span>` : ""}
      </div>
      ${sourceMarkup(item)}
      ${detailsMarkup(item)}
    </li>`;
  }

  function render() {
    if (loadError) {
      host.innerHTML = html`<div class="dk-callout dk-callout--danger bk-inv-error" data-inv-error role="alert">
          <div class="dk-callout__body">
            <p class="dk-callout__title">Could not load inventory</p>
            <p>${escapeHtml(loadError)}</p>
          </div>
          <div class="dk-callout__actions">
            <button type="button" class="dk-button dk-button--secondary" data-inv-retry>Retry</button>
          </div>
        </div>`;
      return;
    }
    const list = sorted();
    if (!list.length) {
      host.innerHTML = html`<div class="dk-empty dk-empty--compact">
          <p class="dk-empty__title">No inventory yet</p>
          <p>Physical purchases land here automatically; use Add to record one from an invoice.</p>
        </div>`;
      return;
    }
    // The one total is everything paid for and still owned: in use, idle and
    // paid-but-pending. Returned and disposed items have left.
    const owned = list.filter((item) => item.status === "in-use" || item.status === "awaiting-delivery");
    const focused = focusedControl();
    host.innerHTML = html`<p class="bk-inv-total" data-inv-total aria-live="polite">
        ${owned.length} ${owned.length === 1 ? "item" : "items"} · ${totalText(sumItems(owned))}
      </p>
      <ul class="bk-inv-list">${list.map((item) => rowMarkup(item)).join("")}</ul>`;
    if (focused) host.querySelector(focused)?.focus({ preventScroll: true });
  }

  // A save that lands re-renders the list; the control that had the focus
  // (a Details summary, a field) gets it back, found by its row and its
  // data-inv-* attribute.
  function focusedControl() {
    const active = host.ownerDocument?.activeElement;
    if (!active || active === host || !host.contains(active)) return "";
    const id = active.closest("[data-inv]")?.dataset.inv;
    if (!id) return "";
    const escape = globalThis.CSS?.escape || String;
    const attr = [...active.attributes].find((candidate) => candidate.name.startsWith("data-inv-"));
    const own = attr ? `[${attr.name}="${escape(attr.value)}"]` : active.tagName.toLowerCase();
    return `[data-inv="${escape(id)}"] ${own}`;
  }

  // A re-render replaces the control that was clicked; send focus where the
  // keyboard goes next, inside the item's Details.
  const focusInDetails = (itemId, selector) =>
    host.querySelector?.(`[data-inv-details="${itemId}"] ${selector}`)?.focus();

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
    else {
      openDetails.delete(id);
      closeEditor(id, details);
    }
  }, true);

  // Collapsing Details ends that item's Edit, inline form and pending
  // confirmation, so reopening it always reads. Only this Details body is
  // swapped back to the read view: the summary keeps its focus, other rows
  // stay as they are, and saved values come from the item as stored.
  function closeEditor(id, details) {
    let editing = false;
    if (editingId === id) { editingId = ""; editing = true; }
    if (exitForm?.itemId === id) { exitForm = null; editing = true; }
    if (imageForm?.itemId === id) { imageForm = null; editing = true; }
    if (confirmRemove?.itemId === id) { confirmRemove = null; editing = true; }
    const item = items.find((candidate) => candidate.id === id);
    if (!editing || !item) return;
    for (const child of [...details.children]) if (child.tagName !== "SUMMARY") child.remove();
    details.insertAdjacentHTML("beforeend", readMarkup(item));
  }

  host.addEventListener("click", (event) => {
    if (event.target.closest("[data-inv-retry]")) {
      void load();
      return;
    }
    const edit = event.target.closest("[data-inv-edit]");
    if (edit) {
      editingId = edit.dataset.invEdit;
      render();
      focusInDetails(editingId, '[data-inv-field="type"]');
      return;
    }
    if (event.target.closest("[data-inv-done]")) {
      const id = event.target.closest("[data-inv]")?.dataset.inv;
      editingId = "";
      exitForm = null;
      imageForm = null;
      confirmRemove = null;
      render();
      focusInDetails(id, `[data-inv-edit="${id}"]`);
      return;
    }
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
    const removeAsk = event.target.closest("[data-inv-remove]");
    if (removeAsk) {
      confirmRemove = {
        itemId: removeAsk.closest("[data-inv]")?.dataset.inv,
        kind: removeAsk.dataset.invRemoveKind,
        index: Number(removeAsk.dataset.invRemove),
      };
      render();
      // The safe answer has the focus, as in the app's confirm dialog.
      focusInDetails(confirmRemove.itemId, "[data-inv-remove-keep]");
      return;
    }
    if (event.target.closest("[data-inv-remove-keep]")) {
      const { itemId, kind, index } = confirmRemove || {};
      confirmRemove = null;
      render();
      focusInDetails(itemId, `[data-inv-remove="${index}"][data-inv-remove-kind="${kind}"]`);
      return;
    }
    if (event.target.closest("[data-inv-remove-yes]")) {
      const asked = confirmRemove;
      if (!asked) return;
      confirmRemove = null;
      const item = items.find((candidate) => candidate.id === asked.itemId);
      const picture = asked.kind === "image";
      const target = item ? (picture ? imagesOf(item) : exitsOf(item))[asked.index] : undefined;
      render();
      if (!target) return;
      focusInDetails(item.id, "> summary");
      safeAction(async () => {
        await save(item.id, picture ? { removeImageUrl: target.url } : { removeDisposalId: target.id });
        setStatus(picture ? "Picture removed." : "Exit record removed.");
      }, picture ? "Could not remove the picture" : "Could not remove the exit record");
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
    // The record itself opens the invoice it was derived from; clicks
    // inside its controls (type select, note input, exit-form labels) stay
    // edits.
    if (event.target.closest("input, select, textarea, button, a, label, summary, details")) return;
    const row = event.target.closest("[data-inv]");
    const item = items.find((candidate) => candidate.id === row?.dataset.inv);
    if (!item?.source) return;
    openTransaction?.(item.source.transactionId);
  });

  host.addEventListener("input", (event) => {
    const exitField = event.target.closest("[data-inv-disposal]");
    if (exitField && exitForm && exitField.dataset.invDisposal !== "kind")
      exitForm[exitField.dataset.invDisposal] = exitField.value;
    const imageField = event.target.closest("[data-inv-image]");
    if (imageField && imageForm)
      imageForm[imageField.dataset.invImage] = imageField.value;
  });

  // A failed load is the list's own state, with its Retry: a toast that
  // clears itself would leave "Loading inventory…" on screen for good. Only
  // a retry shows the loading line; a refresh behind a rendered list (after
  // Add) keeps it in place until the new one arrives.
  async function load() {
    if (loadError) host.innerHTML = "Loading inventory…";
    loadError = "";
    try {
      const result = await api("/inventory");
      items = result.items || [];
    } catch (error) {
      loadError = error.message;
    }
    render();
  }

  return { renderInventory: load };
}
