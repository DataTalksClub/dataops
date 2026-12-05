// Inventory: physical purchases derived from bookkeeping invoices, so the
// balance shows what hardware, phones, audio and furniture the company owns.
// The view is a read-only list of item rows over /api/bookkeeping/inventory
// (one column at every width); new physical purchases land automatically, and
// "Add" records an item for a picked invoice. Every item links back to the
// invoice it came from: an item on its own allocation row opens exactly that
// row's PDF. The one thing a row can do is "Mark received" on a pending item.
import { html } from "./shared.js";
import { formatAmount } from "./bookkeeping-format.js";

export const INVENTORY_TYPES = ["computer", "phone", "audio", "furniture", "accessory", "other"];

const GROUPED = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function createBookkeepingInventory({ surface, api, escapeHtml, safeAction, setStatus, todayIsoDate, openTransaction, openDocument }) {
  const host = surface.querySelector("[data-inventory]");
  let items = [];
  // Why the last load failed; the list shows it until a Retry succeeds.
  let loadError = "";
  // Items whose receipt request is in flight. Renders replace every row, so
  // the button's disabled state is derived from this set, not kept on the node.
  const receiving = new Set();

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

  // The only action a row has: a pending item that has arrived is marked
  // received, which moves it to in use and removes the button.
  const receiveMarkup = (item) => (item.status === "awaiting-delivery"
    ? html`<button type="button" class="dk-button dk-button--secondary bk-inv-receive" data-inv-received="${escapeHtml(item.id)}"${receiving.has(item.id) ? " disabled" : ""}
        aria-label="Mark ${escapeHtml(item.name)} received">Mark received</button>` : "");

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
      ${receiveMarkup(item)}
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

  async function save(id, body) {
    const saved = await api(`/inventory/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    });
    items = items.map((item) => (item.id === id ? saved : item));
    render();
    return saved;
  }

  host.addEventListener("click", (event) => {
    if (event.target.closest("[data-inv-retry]")) {
      void load();
      return;
    }
    const received = event.target.closest("[data-inv-received]");
    if (received) {
      const id = received.dataset.invReceived;
      // One tap, one request per item, across re-renders from other saves.
      if (receiving.has(id)) return;
      receiving.add(id);
      render();
      safeAction(async () => {
        try {
          await save(id, { delivery: "received", receivedDate: today() });
        } finally {
          receiving.delete(id);
          render();
        }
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
    // The record itself opens the invoice it was derived from.
    if (event.target.closest("input, select, textarea, button, a, label")) return;
    const row = event.target.closest("[data-inv]");
    const item = items.find((candidate) => candidate.id === row?.dataset.inv);
    if (!item?.source) return;
    openTransaction?.(item.source.transactionId);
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