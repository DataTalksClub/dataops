// Owner withdrawals of one month: when, the note on the transfer, the
// business account it left and the owner's account it went to. Every row is
// the owner taking money out, so the ledger's counterparty, VAT, type,
// category and invoice columns say nothing here and are not shown.
import { html } from "./shared.js";
import { cashDate, formatAmount, ledgerDate } from "./bookkeeping-format.js";
import { eurValue, originalValue, resolveAccountName, signedAmount } from "./bookkeeping-ledger.js";
import { transactionPath } from "./bookkeeping-paths.js";

// Codes for the owner's own accounts. Which transfer goes to which account
// is stored data (reconcile config); only public bank names live here.
export const WITHDRAWAL_DESTINATIONS = Object.freeze([
  ["n26", "N26"],
  ["revolut", "Revolut"],
  ["sparkasse", "Sparkasse"],
]);
const DESTINATION_LABELS = new Map(WITHDRAWAL_DESTINATIONS);
const SOURCE_ACCOUNT_LABELS = { finom: "Finom", revolut: "Revolut", mercury: "Mercury" };
const DESTINATION_SOURCE_TITLES = {
  set: "Set by hand",
  rule: "From a reconcile rule",
  "payee-name": "From the payee name on the bank statement",
};
const UNKNOWN = "Unknown";
const GENERIC_NOTE = "Owner withdrawal";

export const destinationLabel = (code) => DESTINATION_LABELS.get(String(code || "")) || String(code || "");

/** Ledger transaction id -> its paired bank row and destination, from the month's reconciliation view. */
export function withdrawalLinks(monthView) {
  const links = new Map();
  for (const row of monthView?.rows || []) {
    if (!row?.ledger?.id || !row.bank?.key) continue;
    links.set(String(row.ledger.id), {
      bankKey: String(row.bank.key),
      sourceAccountId: String(row.bank.accountId || ""),
      ...(row.withdrawalDestination ? { withdrawalDestination: row.withdrawalDestination } : {}),
    });
  }
  return links;
}

/** What one withdrawal row shows. A destination is never guessed here: absent means unknown. */
export function withdrawalRow(entry, { links = new Map(), statementLinks = new Map() } = {}) {
  const link = entry.reconciliationOnly ? null : links.get(String(entry.id || ""));
  const destination = entry.withdrawalDestination || link?.withdrawalDestination || null;
  const sourceId = String(entry.sourceAccountId || link?.sourceAccountId || "").toLowerCase();
  const note = String(entry.description || "").trim();
  return {
    date: cashDate(entry),
    note: note === GENERIC_NOTE ? "" : note,
    payee: String(entry.counterparty || "").trim(),
    from: SOURCE_ACCOUNT_LABELS[sourceId] || sourceId || resolveAccountName(entry, statementLinks) || "",
    bankKey: String(entry.bankKey || link?.bankKey || ""),
    destination: destination?.code || "",
    destinationSource: destination?.source || "",
    eur: eurValue(entry),
    original: signedAmount(originalValue(entry), entry.currency),
    transactionId: entry.reconciliationOnly ? "" : String(entry.id || ""),
  };
}

function destinationCell(row, e) {
  if (!row.bankKey) {
    return row.destination
      ? e(destinationLabel(row.destination))
      : html`<span class="bk-withdrawals__unknown" title="No bank statement line is matched to this withdrawal yet">${UNKNOWN}</span>`;
  }
  const options = [...WITHDRAWAL_DESTINATIONS];
  if (row.destination && !DESTINATION_LABELS.has(row.destination)) options.push([row.destination, row.destination]);
  const title = row.destination ? DESTINATION_SOURCE_TITLES[row.destinationSource] || "" : "Destination account not known yet: choose it";
  return html`<select class="bk-inline-select bk-withdrawals__destination${row.destination ? "" : " is-unknown"}"
      data-withdrawal-destination="${e(row.bankKey)}" aria-label="Destination account of the ${e(ledgerDate(row.date))} withdrawal"
      ${title ? `title="${e(title)}"` : ""}>
      <option value=""${row.destination ? "" : " selected"}>${UNKNOWN}</option>
      ${options.map(([code, label]) => html`<option value="${e(code)}"${code === row.destination ? " selected" : ""}>${e(label)}</option>`).join("")}
    </select>`;
}

function noteCell(row, e) {
  const text = row.note ? e(row.note) : "–";
  return row.transactionId
    ? html`<a class="bk-withdrawals__note" href="${e(transactionPath(row.transactionId))}" data-record-link data-open-tx="${e(row.transactionId)}">${text}</a>`
    : text;
}

export function withdrawalsTableMarkup(entries, { monthView = null, statementLinks = new Map(), e }) {
  const links = withdrawalLinks(monthView);
  const rows = entries.map((entry) => withdrawalRow(entry, { links, statementLinks }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const total = rows.reduce((sum, row) => sum + (row.eur === null ? 0 : Math.round(row.eur * 100)), 0) / 100;
  const unconverted = rows.filter((row) => row.eur === null).length;
  return html`<div class="bk-mandatory-payments__table-wrap">
    <table class="bk-withdrawals" aria-label="Owner withdrawals">
      <thead><tr><th>Date</th><th>Note</th><th class="bk-withdrawals__from">From</th><th>To</th><th>Amount</th></tr></thead>
      <tbody>${rows.map((row) => html`<tr${row.transactionId ? ` data-tx="${e(row.transactionId)}"` : ` data-bank-only="${e(row.bankKey)}"`}>
        <td><time datetime="${e(row.date)}">${e(ledgerDate(row.date))}</time></td>
        <td class="bk-withdrawals__what"${row.payee ? ` title="${e(row.payee)}"` : ""}>${noteCell(row, e)}</td>
        <td class="bk-withdrawals__from">${e(row.from || "–")}</td>
        <td class="bk-withdrawals__to">${destinationCell(row, e)}</td>
        <td class="bk-mandatory-payments__amount">${e(row.eur === null ? row.original || "EUR?" : signedAmount(row.eur, "EUR"))}</td>
      </tr>`).join("")}</tbody>
      <tfoot><tr>
        <th scope="row" colspan="2">Total${unconverted ? html` <span class="bk-withdrawals__unconverted">${unconverted} without EUR value not included</span>` : ""}</th>
        <td class="bk-withdrawals__from"></td><td></td>
        <td class="bk-mandatory-payments__amount">${e(total === 0 ? formatAmount(0, "EUR") : signedAmount(total, "EUR"))}</td>
      </tr></tfoot>
    </table></div>`;
}

/** Persist the destination chosen in a row's select, then let the surface reload the month. */
export async function saveWithdrawalDestination(select, { request, workApiUrl, status, done }) {
  const destination = select.value;
  select.disabled = true;
  try {
    await request(workApiUrl("/api/reconcile/withdrawal-destination"), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bankKey: select.dataset.withdrawalDestination, destination }),
    });
    status.textContent = destination ? `Withdrawal destination set to ${destinationLabel(destination)}.` : "Withdrawal destination cleared.";
    done();
  } finally {
    select.disabled = false;
  }
}
