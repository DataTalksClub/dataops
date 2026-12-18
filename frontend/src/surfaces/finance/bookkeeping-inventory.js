// Inventory: physical purchases derived from bookkeeping invoices, so the
// balance shows what hardware, phones, audio and furniture the company owns.
// The view is a list of compact item rows over /api/bookkeeping/inventory
// (one column at every width); new physical purchases land automatically, and
// "Add" records an item for a picked invoice. Every item links back to the
// invoice it came from: an item on its own allocation row opens exactly that
// row's PDF. Tapping an item opens it as a record in a dialog (dakit record
// detail): its state, what it cost, the invoice it came from, and on a
// pending item the one step, "Mark received". Rows carry no other action.
import { recordLayout } from "../../core/record.js";
import { html } from "./shared.js";
import { formatAmount } from "./bookkeeping-format.js";

export const INVENTORY_TYPES = ["computer", "phone", "audio", "furniture", "accessory", "other"];

// The sheet's close control: an X drawn in the icon button's own colour.
const CLOSE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"'
  + ' stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';

const GROUPED = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const TYPE_LABELS = { computer: "Computer", phone: "Phone", audio: "Audio", furniture: "Furniture", accessory: "Accessory", other: "Other" };

export function createBookkeepingInventory({
  surface, api, escapeHtml, setStatus, todayIsoDate, openTransaction, openDocument, onItemChange,
}) {
  const host = surface.querySelector("[data-inventory]");
  const editor = surface.querySelector("[data-inventory-editor]");
  let items = [];
  // Why the last load failed; the list shows it until a Retry succeeds.
  let loadError = "";
  // Receipts in flight, per item. List and sheet renders both replace nodes,
  // so busy state is derived from this map, and a second tap on the same item
  // never sends a second request.
  const writing = new Map();
  // The open sheet: which item, and why its last receipt failed.
  let editing = null;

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

  // The invoice action stays short: "Invoice" plus the invoice number when
  // known, never the item name or the bank's payment description. An item on
  // its own allocation row opens that row's PDF. Items without an allocated document open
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

  // The item itself is the trigger: its name is a button (keyboard and screen
  // readers reach it), and a tap anywhere else on the row does the same.
  function rowMarkup(item) {
    const exited = item.status === "disposed" || item.status === "returned";
    const awaiting = item.status === "awaiting-delivery";
    // Every date says what it dates: the payment while the item is on its
    // way, the purchase once it is a record.
    const date = item.acquisitionDate ? escapeHtml(item.acquisitionDate) : "";
    return html`<li class="bk-inv-row${exited ? " is-disposed" : ""}" data-inv="${escapeHtml(item.id)}">
      <div class="bk-inv-head">
        <button type="button" class="bk-who__name bk-inv-open" data-inv-open="${escapeHtml(item.id)}" aria-haspopup="dialog">${escapeHtml(item.name)}</button>
        <span class="bk-inv-amount">${amountText(item)}</span>
      </div>
      <div class="bk-inv-sub">
        ${chipMarkup(item)}
        ${date ? html`<span class="bk-inv-date"${awaiting ? ` title="Paid ${date}"` : ""}>${date}</span>` : ""}
        ${item.vendor ? html`<span class="bk-inv-vendor">${escapeHtml(item.vendor)}</span>` : ""}
      </div>
      ${sourceMarkup(item)}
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
    host.innerHTML = html`<p class="bk-inv-total" data-inv-total aria-live="polite">
        ${owned.length} ${owned.length === 1 ? "item" : "items"} · ${totalText(sumItems(owned))}
      </p>
      <ul class="bk-inv-list">${list.map((item) => rowMarkup(item)).join("")}</ul>`;
  }

  // ---- The item record: a dk-dialog, a full-screen sheet on a phone ----
  const editedItem = () => (editing ? items.find((item) => item.id === editing.id) || null : null);

  // One state, in the tone the list gives it. In use is the resting state.
  function itemStatus(item) {
    if (item.status === "awaiting-delivery") return { label: "Pending", tone: "warning", attributes: 'data-inv-chip="awaiting-delivery"' };
    if (item.status === "disposed") return { label: "Disposed", tone: "danger" };
    if (item.status === "returned") return { label: "Returned", tone: "danger" };
    return { label: (item.usage || "active") === "idle" ? "Idle" : "In use" };
  }

  // The invoice the item came from, by name: its own PDF, or the payment
  // that lists it.
  function invoiceFact(item) {
    const source = item.source;
    if (!source) return "";
    if (source.documentId) {
      return { html: html`<button type="button" class="bk-text-link" data-inv-document="${escapeHtml(source.documentId)}">Invoice${
        source.invoiceNumber ? html` <span class="dk-mono">${escapeHtml(source.invoiceNumber)}</span>` : ""}</button>` };
    }
    const from = source.counterparty || item.vendor;
    return { html: html`<button type="button" class="bk-text-link" data-inv-source="${escapeHtml(source.transactionId)}">Payment${
      from ? ` to ${escapeHtml(from)}` : ""}</button>` };
  }

  // Read-only apart from the one write: on a pending item "Mark received".
  // Notes, exits and pictures stay out. No input, so a phone keyboard never
  // opens with the sheet.
  function editorMarkup(item) {
    const awaiting = item.status === "awaiting-delivery";
    const busy = writing.has(item.id);
    const date = item.acquisitionDate ? String(item.acquisitionDate) : "";
    const headHtml = recordLayout.headMarkup({
      context: [TYPE_LABELS[item.type] || "", item.vendor || ""].filter(Boolean).join(" · "),
      status: itemStatus(item),
      facts: [
        { text: amountText(item), data: true, attributes: "data-inv-amount" },
        date ? `${awaiting ? "Paid" : "Bought"} ${date}` : null,
      ].filter(Boolean),
    });
    const nextHtml = awaiting
      ? recordLayout.nextMarkup({
          text: "Mark it received when it arrives",
          meta: "Paid for and not delivered yet.",
          actionHtml: html`<button type="button" class="dk-button dk-button--primary" data-inv-editor-action="receive"${
            busy ? ' aria-busy="true" aria-disabled="true"' : ""}>Mark received</button>`,
        })
      : "";
    const facts = recordLayout.factsMarkup([
      ["Received", !awaiting ? item.receivedDate : ""],
      ["Returned", item.status === "returned" ? item.returnedDate : ""],
      ["Disposed", item.status === "disposed" ? item.disposedDate : ""],
      ["Bought with", invoiceFact(item)],
    ]);
    const error = editing.error
      ? html`<p class="dk-field-error" data-inv-editor-error role="alert">${escapeHtml(editing.error)}</p>` : "";
    return html`<div class="dk-dialog__head">
        <h2 id="inventory-editor-title">${escapeHtml(item.name)}</h2>
        <button type="button" class="dk-icon-button" data-inv-editor-action="close" aria-label="Close">${CLOSE_ICON}</button>
      </div>
      <div class="dk-dialog__body">${recordLayout.markup({
        className: "inv-record",
        attributes: `data-inv-record="${escapeHtml(item.id)}"`,
        headHtml,
        nextHtml: nextHtml + error,
        mainHtml: facts,
      })}</div>`;
  }

  // The address names an item the inventory does not have.
  function missingMarkup() {
    return html`<div class="dk-dialog__head">
        <h2 id="inventory-editor-title">Item not found</h2>
        <button type="button" class="dk-icon-button" data-inv-editor-action="close" aria-label="Close">${CLOSE_ICON}</button>
      </div>
      <div class="dk-dialog__body"><div class="dk-empty dk-empty--compact" data-inv-missing>
        <p class="dk-empty__title">This item is not in the inventory</p>
        <p class="dk-empty__desc">It may have been removed, or the link is incomplete.</p>
      </div></div>`;
  }

  // Re-rendering replaces the controls; the one that had focus gets it back.
  // A busy button keeps its focus (aria-disabled, not disabled).
  function renderEditor() {
    if (!editor || !editing) return;
    const item = editedItem();
    if (!item) {
      if (editing.missing) editor.innerHTML = missingMarkup();
      else closeEditor();
      return;
    }
    const focused = globalThis.document?.activeElement;
    const action = focused && editor.contains?.(focused) ? focused.dataset?.invEditorAction : "";
    editor.innerHTML = editorMarkup(item);
    if (action) editor.querySelector?.(`[data-inv-editor-action="${action}"]`)?.focus();
  }

  // `linked` is an open from the address: an unknown id says so in the dialog.
  function openEditor(id, { linked = false } = {}) {
    const item = items.find((candidate) => candidate.id === id);
    if (!editor || loadError || (!item && !linked)) return;
    editing = { id, error: "", missing: !item };
    renderEditor();
    if (!editor.open) editor.showModal();
    onItemChange?.(id);
  }

  function closeEditor() {
    if (editor?.open) editor.close();
    else editing = null;
  }

  // A list render may have replaced the node that opened the sheet; focus
  // returns to that item's trigger as it is now.
  function restoreFocus(id) {
    const trigger = Array.from(host.querySelectorAll?.("[data-inv-open]") || [])
      .find((node) => node.dataset.invOpen === id);
    trigger?.focus();
  }

  // One receipt per item at a time, the same PUT the row used to send.
  // Success updates that item (the total counts pending and in-use alike, so
  // it holds) and closes the sheet; a failure keeps the sheet open with the
  // reason and the button ready for another try.
  async function receive() {
    const item = editedItem();
    if (!item || item.status !== "awaiting-delivery" || writing.has(item.id)) return;
    const id = item.id;
    writing.set(id, "receive");
    editing.error = "";
    renderEditor();
    try {
      const saved = await api(`/inventory/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ delivery: "received", receivedDate: today() }),
      });
      items = items.map((candidate) => (candidate.id === id ? saved : candidate));
      writing.delete(id);
      render();
      if (editing?.id === id) closeEditor();
      setStatus("Marked received; the item is now in use.");
    } catch (error) {
      writing.delete(id);
      const message = `Could not mark the item received: ${error.message}`;
      if (editing?.id === id) {
        editing.error = message;
        renderEditor();
      } else setStatus(message);
    }
  }

  if (editor) {
    editor.addEventListener("click", (event) => {
      // The invoice the item came from: its PDF opens beside the record; the
      // payment is a record of its own, so this one closes first.
      const invoice = event.target.closest("[data-inv-document]");
      if (invoice) return void openDocument?.(invoice.dataset.invDocument);
      const source = event.target.closest("[data-inv-source]");
      if (source) {
        const transactionId = source.dataset.invSource;
        closeEditor();
        return void openTransaction?.(transactionId);
      }
      const button = event.target.closest("[data-inv-editor-action]");
      if (!button || button.getAttribute?.("aria-disabled") === "true") return;
      if (button.dataset.invEditorAction === "close") closeEditor();
      else void receive();
    });
    // A closed sheet keeps nothing: the next open renders the item afresh.
    editor.addEventListener("close", () => {
      const id = editing?.id;
      editing = null;
      editor.innerHTML = "";
      onItemChange?.("");
      if (id) restoreFocus(id);
    });
  }

  host.addEventListener("click", (event) => {
    if (event.target.closest("[data-inv-retry]")) {
      void load();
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
    // The item itself (its name button, or anywhere else on its row) opens
    // its editor in one tap.
    const row = event.target.closest("[data-inv]");
    if (row) openEditor(row.dataset.inv);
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
    renderEditor();
  }

  return { renderInventory: load, openItem: (id) => openEditor(id, { linked: true }) };
}