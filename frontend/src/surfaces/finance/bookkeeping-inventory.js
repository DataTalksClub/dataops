// Inventory: physical purchases derived from bookkeeping invoices, so the
// balance shows what hardware, phones, audio and furniture the company owns.
// The view is a list of compact item rows over /api/bookkeeping/inventory
// (one column at every width); new physical purchases land automatically, and
// "Add" records an item for a picked invoice. One item is one physical thing:
// a purchase of several units is several rows, numbered "1 of 2". What is
// held or on its way heads the page with its count and total; what is on
// record and not held (returned, cancelled, disposed) sits in one closed
// section at the bottom. Every item links back to the invoice it came from.
// Tapping an item opens it as a record in a dialog (dakit record detail):
// its state, what it cost, its photo, the invoice it came from and the one
// next step. Rows carry no other action.
import { recordLayout } from "../../core/record.js";
import { html } from "./shared.js";
import { formatAmount } from "./bookkeeping-format.js";
import { createInventoryPhotos, photoSlotMarkup } from "./inventory-photo.js";

export const INVENTORY_TYPES = ["computer", "phone", "audio", "furniture", "accessory", "other"];

// The sheet's close control: an X drawn in the icon button's own colour.
export const CLOSE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"'
  + ' stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';

const GROUPED = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const TYPE_LABELS = { computer: "Computer", phone: "Phone", audio: "Audio", furniture: "Furniture", accessory: "Accessory", other: "Other" };

// Held or on its way. Everything else is on record and out of the inventory.
const IN_INVENTORY = new Set(["in-use", "awaiting-delivery"]);
export const isInInventory = (item) => IN_INVENTORY.has(item.status);
const awaitsCredit = (item) => (item.status === "returned" || item.status === "cancelled") && !item.credit;
// The closed section says what is inside: "3 · 2 cancelled, 1 returned".
const OUT_STATES = [["cancelled", "cancelled"], ["returned", "returned"], ["disposed", "disposed"]];
export function outSummary(group) {
  const parts = OUT_STATES
    .map(([status, word]) => [group.filter((item) => item.status === status).length, word])
    .filter(([count]) => count > 0)
    .map(([count, word]) => `${count} ${word}`);
  return parts.length > 1 ? `${group.length} · ${parts.join(", ")}` : parts[0] || "";
}

export function createBookkeepingInventory({
  surface, api, escapeHtml, setStatus, todayIsoDate, openTransaction, openDocument, onItemChange,
}) {
  const host = surface.querySelector("[data-inventory]");
  const editor = surface.querySelector("[data-inventory-editor]");
  let items = [];
  // Why the last load failed; the list shows it until a Retry succeeds.
  let loadError = "";
  // Whether the "Not in inventory" section is open, kept across renders.
  let outOpen = false;
  // Credit notes waiting to be linked, by the item each would settle.
  let creditMatches = new Map();
  const photos = createInventoryPhotos({ api, surface });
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
  // not arrived is "Pending", never "in use". Every exit leaves the balance,
  // so they share one tint; an exit the seller has credited is settled.
  const EXITS = { disposed: ["Disposed", "disposedDate"], returned: ["Returned", "returnedDate"], cancelled: ["Cancelled", "cancelledDate"] };
  const credited = (item) => item.credit?.state === "booked";
  function chipMarkup(item) {
    if (item.status === "awaiting-delivery")
      return html`<span class="dk-badge dk-badge--warning bk-inv-chip" data-inv-chip="awaiting-delivery">Pending</span>`;
    if (credited(item))
      return html`<span class="dk-badge dk-badge--success bk-inv-chip" data-inv-chip="credited">Credited</span>`;
    const exit = EXITS[item.status];
    if (exit) {
      const date = item[exit[1]] ? html` · ${escapeHtml(item[exit[1]])}` : "";
      return html`<span class="dk-badge dk-badge--danger bk-inv-chip" data-inv-chip="${item.status}">${exit[0]}${date}</span>`;
    }
    return (item.usage || "active") === "idle" ? html`<span class="bk-inv-state">Idle</span>` : "";
  }
  // Which unit of a several-unit purchase this is.
  const unitText = (item) => (Number(item.units) > 1 ? `${item.unit} of ${item.units}` : "");

  // The invoice action is the one word "Invoice" on every row, never the
  // item name, the invoice number or the bank's payment description. An item
  // on its own allocation row opens that row's PDF. Items without an
  // allocated document open the payment, which lists their invoice.
  function sourceMarkup(item) {
    const source = item.source;
    if (!source) return "";
    const when = escapeHtml(source.date || item.acquisitionDate || "");
    const paymentTitle = `Open the payment from ${when} with all its invoices and evidence`;
    if (!source.documentId)
      return html`<div class="bk-inv-links"><button type="button" class="bk-inv-link" data-inv-source="${escapeHtml(source.transactionId)}"
          title="${paymentTitle}" aria-label="Open the invoice for ${escapeHtml(item.name)}">Invoice</button></div>`;
    return html`<div class="bk-inv-links">
        <button type="button" class="bk-inv-link" data-inv-document="${escapeHtml(source.documentId)}"
          title="Open the invoice PDF${source.invoiceNumber ? ` ${escapeHtml(source.invoiceNumber)}` : ""}"
          aria-label="Open the invoice for ${escapeHtml(item.name)}">Invoice</button>
      </div>`;
  }

  // The item itself is the trigger: its name is a button (keyboard and screen
  // readers reach it), and a tap anywhere else on the row does the same.
  function rowMarkup(item) {
    const awaiting = item.status === "awaiting-delivery";
    // Every date says what it dates: the payment while the item is on its
    // way, the purchase once it is a record.
    const date = item.acquisitionDate ? escapeHtml(item.acquisitionDate) : "";
    const unit = unitText(item);
    return html`<li class="bk-inv-row" data-inv="${escapeHtml(item.id)}">
      ${photoSlotMarkup(item, photos, "bk-inv-thumb")}
      <div class="bk-inv-head">
        <button type="button" class="bk-who__name bk-inv-open" data-inv-open="${escapeHtml(item.id)}" aria-haspopup="dialog">${escapeHtml(item.name)}</button>
        <span class="bk-inv-amount">${amountText(item)}</span>
      </div>
      <div class="bk-inv-sub">
        ${chipMarkup(item)}
        ${unit ? html`<span class="bk-inv-unit">${unit}</span>` : ""}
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
    // The one total is everything paid for and still held: in use, idle and
    // paid-but-pending. It counts exactly the rows of the main list; what was
    // returned, cancelled or disposed is listed below it, closed.
    const owned = list.filter(isInInventory);
    const out = list.filter((item) => !isInInventory(item));
    host.innerHTML = html`<p class="bk-inv-total" data-inv-total aria-live="polite">
        ${owned.length} ${owned.length === 1 ? "item" : "items"} · ${totalText(sumItems(owned))}
      </p>
      ${owned.length ? html`<ul class="bk-inv-list" data-inv-list="in">${owned.map((item) => rowMarkup(item)).join("")}</ul>` : ""}
      ${out.length ? recordLayout.disclosureMarkup({
        className: "bk-inv-out",
        attributes: "data-inv-out",
        title: "Not in inventory",
        meta: outSummary(out),
        open: outOpen,
        bodyHtml: html`<ul class="bk-inv-list" data-inv-list="out">${out.map((item) => rowMarkup(item)).join("")}</ul>`,
      }) : ""}`;
    photos.fill();
  }

  // ---- The item record: a dk-dialog, a full-screen sheet on a phone ----
  const editedItem = () => (editing ? items.find((item) => item.id === editing.id) || null : null);

  // One state, in the tone the list gives it. In use is the resting state.
  function itemStatus(item) {
    if (item.status === "awaiting-delivery") return { label: "Pending", tone: "warning", attributes: 'data-inv-chip="awaiting-delivery"' };
    if (credited(item)) return { label: "Credited", tone: "success", attributes: 'data-inv-chip="credited"' };
    if (EXITS[item.status]) return { label: EXITS[item.status][0], tone: "danger", attributes: `data-inv-chip="${item.status}"` };
    return { label: (item.usage || "active") === "idle" ? "Idle" : "In use" };
  }

  // The seller's credit note, by name: its ledger row once booked, its
  // draft in the invoice review while it waits there.
  const creditName = (credit) => `Credit note${credit.invoiceNumber ? ` ${credit.invoiceNumber}` : ""}`;
  function creditFact(item) {
    const credit = item.credit;
    if (!credit) return "";
    const name = escapeHtml(creditName(credit));
    if (credit.state === "booked")
      return { html: html`<button type="button" class="bk-text-link" data-inv-source="${escapeHtml(credit.transactionId)}">${name}</button>` };
    const href = `/bookkeeping?view=invoices&amp;invoice=${escapeHtml(credit.invoiceId)}`;
    return { html: html`<a class="bk-text-link" data-inv-credit-draft href="${href}">${name}</a>` };
  }

  // The one next step. Pending: receive it, or confirm that the order was
  // cancelled. Returned or cancelled: the seller's credit note, offered for
  // linking when one matches. A booked credit note ends the record.
  function nextBand(item, busy) {
    const action = (name, label, variant = "primary") => html`<button type="button" class="dk-button dk-button--${variant}" data-inv-editor-action="${name}"${
      busy ? ' aria-busy="true" aria-disabled="true"' : ""}>${label}</button>`;
    if (item.status === "awaiting-delivery" && editing.confirm === "cancel")
      return recordLayout.nextMarkup({
        text: "Cancel this order?",
        attributes: "data-inv-confirm",
        actionHtml: action("cancel", "Order cancelled") + action("keep", "Keep", "secondary"),
      });
    if (item.status === "awaiting-delivery")
      return recordLayout.nextMarkup({
        text: "Mark it received when it arrives",
        actionHtml: action("receive", "Mark received"),
      });
    if (item.credit?.state === "in-review")
      return recordLayout.nextMarkup({ text: "Review the credit note", attributes: 'data-inv-next="credit-review"' });
    if (!awaitsCredit(item)) return "";
    const match = creditMatches.get(item.id);
    if (!match)
      return recordLayout.nextMarkup({
        text: `Waiting for the credit note${item.vendor ? ` from ${item.vendor}` : ""}`,
        attributes: 'data-inv-next="credit-awaited"',
        idle: true,
      });
    const others = match.itemIds.length - 1;
    return recordLayout.nextMarkup({
      text: `${creditName(match.creditNote)} matches${others > 0 ? ` this and ${others} more ${others === 1 ? "item" : "items"}` : ""}`,
      attributes: 'data-inv-next="credit-match"',
      actionHtml: action("link-credit", "Link credit note"),
    });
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

  // The item's writes: on a pending item "Mark received" (and, in More,
  // that the order was cancelled), the credit note link on an item that
  // went back or never came, and its photo. Notes and exits stay out. No
  // text input, so a phone keyboard never opens with the sheet.
  function editorMarkup(item) {
    const awaiting = item.status === "awaiting-delivery";
    const busy = writing.has(item.id);
    const date = item.acquisitionDate ? String(item.acquisitionDate) : "";
    const headHtml = recordLayout.headMarkup({
      context: [TYPE_LABELS[item.type] || "", item.vendor || "", unitText(item)].filter(Boolean).join(" · "),
      status: itemStatus(item),
      facts: [
        { text: amountText(item), data: true, attributes: "data-inv-amount" },
        // Something that never arrived was paid for, not bought.
        date ? `${awaiting || item.status === "cancelled" ? "Paid" : "Bought"} ${date}` : null,
      ].filter(Boolean),
      more: awaiting && editing.confirm !== "cancel"
        ? [{ label: "Order cancelled", attributes: 'data-inv-editor-action="ask-cancel"' }] : [],
    });
    const nextHtml = nextBand(item, busy);
    const facts = recordLayout.factsMarkup([
      ["Received", !awaiting && item.status !== "cancelled" ? item.receivedDate : ""],
      ["Returned", item.status === "returned" ? item.returnedDate : ""],
      ["Cancelled", item.status === "cancelled" ? item.cancelledDate : ""],
      ["Disposed", item.status === "disposed" ? item.disposedDate : ""],
      ["Credited with", creditFact(item)],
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
        mainHtml: photos.blockMarkup(item, { busy: writing.get(item.id) === "photo", escapeHtml }) + facts,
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
    photos.fill();
    if (action) editor.querySelector?.(`[data-inv-editor-action="${action}"]`)?.focus();
  }

  // `linked` is an open from the address: an unknown id says so in the dialog.
  function openEditor(id, { linked = false } = {}) {
    const item = items.find((candidate) => candidate.id === id);
    if (!editor || loadError || (!item && !linked)) return;
    editing = { id, error: "", missing: !item, confirm: "" };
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

  // The other writes on the open item, one at a time per item: the sheet
  // stays open and shows the item as the server now has it; a failure
  // keeps it open with the reason.
  async function change(kind, send, failure) {
    const item = editedItem();
    if (!item || writing.has(item.id)) return;
    const id = item.id;
    writing.set(id, kind);
    editing.error = "";
    renderEditor();
    try {
      await send(item);
      writing.delete(id);
      if (editing?.id === id) editing.confirm = "";
      await load();
    } catch (error) {
      writing.delete(id);
      const message = `${failure}: ${error.message}`;
      if (editing?.id === id) {
        editing.error = message;
        renderEditor();
      } else setStatus(message);
    }
  }
  const put = (id, body) => api(`/inventory/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(body) });
  const cancelOrder = () => change("cancel",
    (item) => put(item.id, { disposal: { kind: "cancelled", date: today() } }),
    "Could not record the cancellation");
  // The match names every item the note settles; linking it links them all.
  const linkCredit = () => change("credit", async (item) => {
    const match = creditMatches.get(item.id);
    if (!match) return;
    for (const id of match.itemIds) await put(id, { creditNote: match.creditNote.ref });
  }, "Could not link the credit note");
  const savePhoto = (file) => change("photo", (item) => photos.upload(item.id, file), "Could not save the photo");
  const removePhoto = () => change("photo", (item) => photos.remove(item.id), "Could not remove the photo");

  if (editor) {
    photos.bind(editor, { savePhoto, removePhoto });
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
      const action = button.dataset.invEditorAction;
      if (action === "close") closeEditor();
      else if (action === "receive") void receive();
      else if (action === "cancel") void cancelOrder();
      else if (action === "link-credit") void linkCredit();
      else if (action === "ask-cancel" || action === "keep") {
        editing.confirm = action === "ask-cancel" ? "cancel" : "";
        renderEditor();
      }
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

  // The section's own toggle is the only thing a press on its summary does.
  host.addEventListener("toggle", (event) => {
    if (event.target?.matches?.("[data-inv-out]")) outOpen = event.target.open;
  }, true);
  host.addEventListener("click", (event) => {
    if (event.target.closest("summary")) return;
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
    // Only an item waiting for its credit note has a match to look up; a
    // failed lookup leaves the item waiting, which is still true.
    creditMatches = new Map();
    if (!loadError && items.some(awaitsCredit)) {
      try {
        const result = await api("/inventory/credit-note-matches");
        for (const match of result.matches || [])
          for (const id of match.itemIds || []) creditMatches.set(id, match);
      } catch { /* the item keeps waiting */ }
    }
    render();
    renderEditor();
  }

  return { renderInventory: load, openItem: (id) => openEditor(id, { linked: true }) };
}