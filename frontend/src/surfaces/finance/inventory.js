// Inventory surface: the company's physical property at /inventory, fully
// separate from the bookkeeping ledger surface. Items derive from bookkeeping
// invoices (2022+), each row keeps its provenance link (the payment opens as
// its own record page in Bookkeeping and returns here), and tapping an item
// opens it as a record in a dialog. The open item (?item=) rides the
// address, so a link reopens it. "Add" records an item by hand for a picked invoice: one
// invoice can yield several items that share it, and a purchase of several
// units of one thing records one item per unit.
import { CLOSE_ICON, createBookkeepingInventory, INVENTORY_TYPES } from "./bookkeeping-inventory.js";
import { INVOICE_SOURCE_PREFIX } from "./bookkeeping-ledger.js";
import { transactionPath } from "./bookkeeping-paths.js";
import { rememberRecordOrigin } from "./record-page.js";
import { formatAmount } from "./bookkeeping-format.js";
import { html } from "./shared.js";

export function inventorySurfaceMarkup() {
  // Not the bookkeeping header: on a phone that one hands the page name to
  // its period navigator, while the shell's topbar shows only the app
  // wordmark. Here the h1 is the one visible title at every width.
  return html`<header class="dk-page-header inv-header">
      <div class="dk-page-header__main"><h1 class="dk-page-header__title">Inventory</h1></div>
      <button type="button" class="dk-button dk-button--primary" data-inventory-add>Add</button>
    </header>
    <p data-inventory-status class="dk-toast bk-status" role="status"></p>
    <div class="bookkeeping-inventory" data-inventory aria-live="polite">Loading inventory…</div>
    <!-- At the surface root: a dialog inside a hidden ancestor cannot be shown. -->
    <dialog class="dk-dialog" data-inventory-editor aria-labelledby="inventory-editor-title"></dialog>
    <dialog class="dk-dialog bk-add-dialog" data-inventory-add-dialog aria-labelledby="inventory-add-dialog-title">
      <div class="dk-dialog__head">
        <div>
          <h2 id="inventory-add-dialog-title">Add to inventory</h2>
          <p data-add-hint>Pick the invoice the item was bought on.</p>
        </div>
        <button type="button" class="dk-icon-button" data-add-close aria-label="Close">${CLOSE_ICON}</button>
      </div>
      <div class="dk-dialog__body bk-add-picker" data-add-picker></div>
    </dialog>`;
}

export function createInventorySurface(context) {
  const {
    documentList,
    escapeHtml,
    request,
    setRouteTitle,
    todayIsoDate,
    workApiUrl,
  } = context;
  const locationRef = context.locationRef || globalThis.location;
  const historyRef = context.historyRef || globalThis.history;

  async function renderInventorySurface() {
    documentList.replaceChildren();
    const surface = document.createElement("section");
    surface.className = "bookkeeping-surface inventory-surface";
    surface.innerHTML = inventorySurfaceMarkup();
    documentList.append(surface);
    setRouteTitle("Inventory");

    const status = surface.querySelector("[data-inventory-status]");
    const api = (path, options = {}) =>
      request(workApiUrl(`/api/bookkeeping${path}`), {
        headers: {
          "content-type": "application/json",
          ...(options.headers || {}),
        },
        ...options,
      });

    let statusTimer = null;
    const setStatus = (text) => {
      status.textContent = text;
      clearTimeout(statusTimer);
      if (text) statusTimer = setTimeout(() => { status.textContent = ""; }, 6000);
    };
    async function safeAction(action, fallback) {
      try {
        await action();
      } catch (error) {
        setStatus(`${fallback}: ${error.message}`);
      }
    }
    function openDocument(id) {
      // The tab opens inside the click task; waiting for the URL first gets
      // it blocked as a popup.
      const tab = globalThis.open?.("", "_blank");
      void safeAction(async () => {
        const fromInvoice = String(id).startsWith(INVOICE_SOURCE_PREFIX);
        const result = fromInvoice
          ? await api(`/invoices/${encodeURIComponent(String(id).slice(INVOICE_SOURCE_PREFIX.length))}/document`)
          : await api(`/documents/${encodeURIComponent(id)}/download?disposition=inline`);
        const url = fromInvoice ? result.url : result.downloadUrl;
        if (tab) tab.location.href = url;
      }, "Could not open the file");
    }

    let openItemId = "";
    // The open item rides the address, replaced in place: Back leaves the
    // inventory, as it did before records had an address. A surface the
    // shell has replaced no longer writes it.
    const linked = new URLSearchParams(locationRef?.search || "");
    function syncUrl() {
      if (!historyRef?.replaceState || !surface.isConnected) return;
      if (String(locationRef?.pathname || "").replace(/\/+$/, "") !== "/inventory") return;
      const next = `/inventory${openItemId ? `?item=${encodeURIComponent(openItemId)}` : ""}`;
      if (`${locationRef.pathname}${locationRef.search}` !== next) historyRef.replaceState(historyRef.state, "", next);
    }
    // An item's payment is a bookkeeping transaction: its record page, with the way back here.
    function openTransaction(id) {
      rememberRecordOrigin({ label: "Inventory", href: `${locationRef.pathname}${locationRef.search}` });
      context.navigateCanonicalWorkspace?.(transactionPath(id), {});
    }

    const inventory = createBookkeepingInventory({
      surface,
      api,
      escapeHtml,
      setStatus,
      todayIsoDate,
      openTransaction,
      openDocument,
      onItemChange: (id) => {
        openItemId = id;
        syncUrl();
      },
    });

    // The Add picker: pick an invoice from the ledger list, then describe the
    // item it stands for. The form stays open so one payment that bought two
    // things records both, sharing the invoice as their source.
    const addDialog = surface.querySelector("[data-inventory-add-dialog]");
    const addPicker = addDialog.querySelector("[data-add-picker]");
    const addHint = addDialog.querySelector("[data-add-hint]");
    let addState = null;
    const money = (value) => formatAmount(String(Math.abs(Number(value || 0))), "EUR");

    function renderAddPicker() {
      if (!addState?.transactions) {
        addPicker.innerHTML = html`<p class="bk-add-loading">Loading invoices…</p>`;
        return;
      }
      if (!addState.transaction) {
        const query = String(addState.query || "").trim().toLowerCase();
        const matches = addState.transactions
          .filter((tx) => !query || `${tx.description || ""} ${tx.counterparty || ""}`.toLowerCase().includes(query))
          .slice(0, 50);
        addHint.textContent = "Pick the invoice the item was bought on.";
        addPicker.innerHTML = html`<input class="dk-input bk-add-search" data-add-search type="search" enterkeyhint="search" value="${escapeHtml(addState.query || "")}"
            placeholder="Search invoices…" aria-label="Search invoices" />
          ${matches.length ? html`<div class="bk-add-options">${matches.map((tx) => html`<button type="button" class="bk-add-option" data-add-tx="${escapeHtml(tx.id)}">
              <span class="bk-add-date">${escapeHtml(String(tx.paidDate || tx.transactionDate || ""))}</span>
              <span class="bk-add-what">${escapeHtml(String(tx.description || "(no description)"))}</span>
              <span class="bk-add-vendor">${escapeHtml(String(tx.counterparty || ""))}</span>
              <span class="bk-add-amount">${money(tx.amountEur || tx.amount)}</span>
            </button>`).join("")}</div>`
          : html`<p class="bk-add-loading">No invoice matches.</p>`}`;
        // Re-rendering on every keystroke replaces the input; put the caret
        // back so typing continues at the end.
        const search = addPicker.querySelector("[data-add-search]");
        if (search) {
          search.focus();
          const end = search.value.length;
          search.setSelectionRange(end, end);
        }
        return;
      }
      const tx = addState.transaction;
      addHint.textContent = "Describe the item this invoice bought. Keep the form open to record another item from the same invoice.";
      addPicker.innerHTML = html`<p class="bk-add-invoice">${escapeHtml(String(tx.paidDate || tx.transactionDate || ""))} ·
          ${escapeHtml(String(tx.counterparty || ""))} · ${money(tx.amountEur || tx.amount)}:
          ${escapeHtml(String(tx.description || "(no description)"))}</p>
        <label>Name
          <input class="dk-input" data-add-field="name" value="${escapeHtml(addState.name || "")}"
            placeholder="Make and model, e.g. Sennheiser HD 450BT" aria-label="Item name" />
        </label>
        <label>Units
          <input class="dk-input" type="number" inputmode="numeric" min="1" max="50" step="1" data-add-field="quantity"
            value="${escapeHtml(String(addState.quantity || "1"))}" aria-label="Number of units" />
        </label>
        <label>Type
          <select class="dk-input" data-add-field="type" aria-label="Item type">
            <option value="">Auto</option>
            ${INVENTORY_TYPES.map((type) => html`<option value="${type}"${type === addState.type ? " selected" : ""}>${type}</option>`).join("")}
          </select>
        </label>
        <label>Note
          <input class="dk-input" data-add-field="notes" value="${escapeHtml(addState.notes || "")}"
            placeholder="optional" aria-label="Item note" />
        </label>
        <div class="bk-add-actions">
          <button type="button" class="dk-button dk-button--primary" data-add-save>Add item</button>
          <button type="button" class="dk-button dk-button--secondary" data-add-back>Back</button>
        </div>`;
    }

    async function addFromInvoice() {
      const tx = addState?.transaction;
      if (!tx) return;
      const name = String(addState.name || "").trim();
      const type = String(addState.type || "");
      const notes = String(addState.notes || "").trim();
      const quantity = Number(addState.quantity || 1);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) throw new Error("units must be a whole number from 1 to 50");
      // No name means the backend names the item from the invoice description.
      // Units are sent once the field was used: several units become one item
      // each at the unit price, and 1 confirms a count that is part of a name.
      const result = await api("/inventory/items", {
        method: "POST",
        body: JSON.stringify({
          transactionId: tx.id,
          ...(name ? { name } : {}),
          ...(quantity > 1 || addState.quantityTouched ? { quantity } : {}),
          ...(type ? { type } : {}),
          ...(notes ? { notes } : {}),
        }),
      });
      const added = result?.items || [];
      setStatus(added.length > 1
        ? `Added ${added.length} items to the inventory.`
        : `Added ${added[0]?.name || name || tx.description || "the item"} to the inventory.`);
      addState.name = "";
      addState.notes = "";
      addState.quantity = "1";
      addState.quantityTouched = false;
      renderAddPicker();
      await inventory.renderInventory();
    }

    addPicker.addEventListener("click", (event) => {
      const option = event.target.closest("[data-add-tx]");
      if (option) {
        addState.transaction = addState.transactions.find((tx) => tx.id === option.dataset.addTx) || null;
        renderAddPicker();
        return;
      }
      if (event.target.closest("[data-add-back]")) {
        addState.transaction = null;
        renderAddPicker();
        return;
      }
      if (event.target.closest("[data-add-save]")) {
        void safeAction(addFromInvoice, "Could not add the item");
      }
    });

    addDialog.querySelector("[data-add-close]").addEventListener("click", () => addDialog.close());

    addPicker.addEventListener("input", (event) => {
      const search = event.target.closest("[data-add-search]");
      if (search) {
        addState.query = search.value;
        renderAddPicker();
        return;
      }
      const field = event.target.closest("[data-add-field]");
      if (field && addState) {
        addState[field.dataset.addField] = field.value;
        if (field.dataset.addField === "quantity") addState.quantityTouched = true;
      }
    });

    surface.querySelector("[data-inventory-add]").addEventListener("click", () => {
      addState = addState && addState.transactions ? addState : { transactions: null, query: "", transaction: null, name: "", type: "", notes: "" };
      addState.transaction = null;
      renderAddPicker();
      addDialog.showModal();
      if (!addState.transactions) {
        void safeAction(async () => {
          const result = await api("/transactions");
          if (addState) addState.transactions = (result.items || [])
            .filter((tx) => tx.entryType === "expense" && tx.voidStatus !== "voided");
          renderAddPicker();
        }, "Could not load invoices");
      }
    });

    await inventory.renderInventory();
    // A link to an item reopens it over the list.
    if (linked.get("item")) inventory.openItem(linked.get("item"));
  }

  return { renderInventorySurface };
}
