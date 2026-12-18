// The month footer of the transaction table: what the Net and VAT columns
// add up to, the same money including VAT, how the two relate, and every
// row the totals leave out. A reader must be able to reconcile each figure
// with the rows on screen, so nothing is excluded silently.
import { html } from "./shared.js";
import { formatAmount } from "./bookkeeping-format.js";
import {
  allocationLedgerEntry,
  amountClass,
  eurValue,
  isSupplierCreditEntry,
  ledgerVatEur,
  netValue,
  originalValue,
  signedAmount,
} from "./bookkeeping-ledger.js";

const COLUMN_COUNT = 8;
const UNCONVERTED_AMOUNTS_SHOWN = 4;

const cents = (value) => Math.sign(value) * Math.round(Math.abs(value) * 100 + 1e-8);

// Invoice drafts still pending review are not transactions yet, and a
// statement line awaiting its receipt has no ledger row: both are listed in
// the table but stay out of every total (Finance summary source rules).
export const countsInLedgerTotals = (entry) => !entry.pendingInvoiceDraft && !entry.missingReceipt;

/** One displayed row: an allocation child, or the entry itself. */
function displayedRows(entry, financeEntriesById) {
  if (entry.reconciliationOnly) return [{ gross: eurValue(entry), net: eurValue(entry), vat: 0, entry }];
  const allocations = Array.isArray(entry.allocations) ? entry.allocations : [];
  if (allocations.length) {
    return allocations.map((allocation) => {
      const child = allocationLedgerEntry(entry, allocation);
      return { gross: eurValue(child), net: netValue(child, child), vat: ledgerVatEur(child) ?? 0, entry: child };
    });
  }
  // Same value the row prints in the Net column (a pending draft has no
  // Finance entry yet, so its row shows the parsed invoice amount as is).
  const financeEntry = financeEntriesById.get(entry.id);
  return [{ gross: eurValue(entry), net: netValue(entry, financeEntry), vat: ledgerVatEur(financeEntry) ?? 0, entry }];
}

function originalText(entry) {
  return signedAmount(originalValue(entry), entry.currency);
}

/**
 * Every figure the footer prints, in EUR. Cash counts each payment once
 * (the parent of its invoice rows); Net and VAT follow the displayed rows.
 * Identity, exact to the cent:
 * cashTotal = net + vatOnIncome - vatOnExpenses - supplierCredits.net + unallocated
 */
export function monthTotals(group, financeEntriesById = new Map()) {
  const sums = { net: 0, vat: 0, moneyIn: 0, moneyOut: 0, vatOnIncome: 0, vatOnExpenses: 0, creditNet: 0 };
  const totals = {
    rows: 0,
    counted: 0,
    pending: { count: 0, net: 0, unconverted: 0 },
    awaitingReceipt: { count: 0, net: 0, unconverted: 0 },
    unconverted: { count: 0, amounts: [] },
  };
  let credits = 0;
  for (const entry of group.entries) {
    const rows = displayedRows(entry, financeEntriesById);
    totals.rows += rows.length;
    const excluded = entry.pendingInvoiceDraft ? totals.pending : entry.missingReceipt ? totals.awaitingReceipt : null;
    if (excluded) {
      for (const row of rows) {
        excluded.count += 1;
        if (row.net === null) excluded.unconverted += 1;
        else excluded.net += cents(row.net);
      }
      continue;
    }
    // A supplier credit reduces expenses: part of the Net column, but
    // neither money in nor money out (Finance contra-expense rule).
    const credit = isSupplierCreditEntry(entry);
    const payment = eurValue(entry);
    if (payment !== null && !credit) {
      if (payment >= 0) sums.moneyIn += cents(payment);
      else sums.moneyOut -= cents(payment);
    }
    for (const row of rows) {
      if (row.gross === null || row.net === null) {
        totals.unconverted.count += 1;
        const text = originalText(row.entry);
        if (text) totals.unconverted.amounts.push(text);
        continue;
      }
      totals.counted += 1;
      const gross = cents(row.gross), net = cents(row.net);
      sums.net += net;
      sums.vat += cents(row.vat);
      if (credit) {
        credits += 1;
        sums.creditNet += net;
      } else if (gross >= 0) sums.vatOnIncome += gross - net;
      else sums.vatOnExpenses += net - gross;
    }
  }
  const cash = sums.moneyIn - sums.moneyOut;
  totals.pending.net /= 100;
  totals.awaitingReceipt.net /= 100;
  return {
    ...totals,
    net: sums.net / 100,
    vat: sums.vat / 100,
    moneyIn: sums.moneyIn / 100,
    moneyOut: sums.moneyOut / 100,
    cashTotal: cash / 100,
    vatOnIncome: sums.vatOnIncome / 100,
    vatOnExpenses: sums.vatOnExpenses / 100,
    supplierCredits: { count: credits, net: sums.creditNet / 100 },
    // A payment whose invoice rows do not add up to it (or lack EUR values).
    unallocated: (cash - (sums.net + sums.vatOnIncome - sums.vatOnExpenses - sums.creditNet)) / 100,
  };
}

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const signedEur = (value) => signedAmount(value, "EUR");

/** Plain-text parts of the "Not counted" line; empty when every row counts. */
export function excludedRowsText(totals) {
  const parts = [];
  const withoutEur = (count) => (count ? `, ${count} more without EUR value` : "");
  if (totals.pending.count) {
    const { count, net, unconverted } = totals.pending;
    parts.push(count === unconverted
      ? `${plural(count, "pending review row")} without EUR value`
      : `${plural(count, "pending review row")} ${signedEur(net)}${withoutEur(unconverted)}`);
  }
  if (totals.awaitingReceipt.count) {
    const { count, net, unconverted } = totals.awaitingReceipt;
    parts.push(count === unconverted
      ? `${plural(count, "statement line")} awaiting a receipt, without EUR value`
      : `${plural(count, "statement line")} awaiting a receipt ${signedEur(net)}${withoutEur(unconverted)}`);
  }
  if (totals.unconverted.count) {
    const { count, amounts } = totals.unconverted;
    const shown = amounts.slice(0, UNCONVERTED_AMOUNTS_SHOWN);
    const rest = count - shown.length;
    const list = shown.length ? `: ${shown.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}` : "";
    parts.push(`${plural(count, "row")} without EUR value${list}`);
  }
  return parts;
}

// An operator travels with the figure after it, so a wrapped line never ends in a dangling sign.
function figure(label, value, tone, e, { title = "", sign = "" } = {}) {
  const amount = html`<span class="dk-mono${amountClass(tone)}">${e(formatAmount(value, "EUR"))}</span>`;
  const operator = sign ? html`<span class="bk-month__totals-op" aria-hidden="true">${sign}</span> ` : "";
  return html`<span class="bk-month__totals-figure"${title ? ` title="${e(title)}"` : ""}>${operator}${label} ${amount}</span>`;
}

export function monthTotalsRowMarkup(group, financeEntriesById, e) {
  const t = monthTotals(group, financeEntriesById);
  const excluded = excludedRowsText(t);
  const hasVat = t.vatOnIncome !== 0 || t.vatOnExpenses !== 0;
  const hasCredits = t.supplierCredits.count > 0;
  const hasUnallocated = t.unallocated !== 0;
  const counted = t.counted === t.rows ? "" : html`<span class="bk-month__totals-count">${t.counted} of ${t.rows} rows</span>`;
  const derivation = hasVat || hasCredits || hasUnallocated
    ? html`<div class="bk-month__totals-line" data-totals-derivation>
          <span class="bk-month__totals-name">Net to cash</span>
          <span class="bk-month__totals-figures">
            ${figure("Net", t.net, 0, e)}
            ${hasVat ? figure("VAT on income", t.vatOnIncome, 0, e, { sign: "+" }) : ""}
            ${hasVat ? figure("VAT on expenses", t.vatOnExpenses, 0, e, { sign: "−" }) : ""}
            ${hasCredits ? figure("Supplier refunds", t.supplierCredits.net, 0, e, { sign: "−",
              title: "Refunds reduce expenses in the Net column and are neither money in nor money out" }) : ""}
            ${hasUnallocated ? figure("Not split into invoice rows", t.unallocated, 0, e, { sign: "+",
              title: "Payments whose invoice rows do not add up to the payment amount in EUR" }) : ""}
            ${figure("Grand total", t.cashTotal, 0, e, { sign: "=" })}
          </span>
        </div>`
    : "";
  return html`<tr class="bk-month__column-totals">
      <th colspan="2" scope="row" data-month-total="${e(group.month)}">
        <span class="bk-month__totals-label">Total</span>${counted}
      </th>
      <td class="bk-col-money bk-col-eur${amountClass(t.net)}" title="Net column total">${e(formatAmount(t.net, "EUR"))}</td>
      <td class="bk-col-vat" title="VAT column total in EUR">${e(formatAmount(t.vat, "EUR"))}</td>
      <td colspan="${COLUMN_COUNT - 4}" class="bk-month__totals-spacer"></td>
    </tr>
    <tr class="bk-month__totals-row">
      <td colspan="${COLUMN_COUNT}" class="bk-month__totals-cash">
        <div class="bk-month__totals-line" data-totals-cash>
          <span class="bk-month__totals-name">Cash incl. VAT</span>
          <span class="bk-month__totals-figures">
            ${figure("Money in", t.moneyIn, t.moneyIn, e)}
            ${figure("Money out", t.moneyOut, -t.moneyOut, e, { sign: "−" })}
            ${figure("Grand total", t.cashTotal, t.cashTotal, e, { sign: "=", title: "Money in minus money out" })}
          </span>
        </div>
        ${derivation}
        ${excluded.length ? html`<div class="bk-month__totals-line" data-totals-excluded>
          <span class="bk-month__totals-name">Not counted</span>
          <span class="bk-month__totals-figures">
            ${excluded.map((part) => html`<span class="bk-month__totals-note">${e(part)}</span>`).join("")}
          </span>
        </div>` : ""}
      </td>
    </tr>`;
}
