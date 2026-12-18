// The month footer of the transaction table: one Total row with what the
// Net and VAT columns add up to. Every row on screen counts, including
// invoices still pending review and statement lines awaiting a receipt.
import { html } from "./shared.js";
import { formatAmount } from "./bookkeeping-format.js";
import {
  allocationLedgerEntry,
  amountClass,
  eurValue,
  ledgerVatEur,
  originalValue,
} from "./bookkeeping-ledger.js";

const COLUMN_COUNT = 9;
const DAY_MS = 24 * 60 * 60 * 1000;

const cents = (value) => Math.sign(value) * Math.round(Math.abs(value) * 100 + 1e-8);
const currencyOf = (entry) => String(entry?.currency || "EUR").toUpperCase();
const positive = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

// Invoice drafts still pending review are not transactions yet, and a
// statement line awaiting its receipt has no ledger row. The reconciliation
// sums of a month keep them out; the Total row of the table counts them.
export const countsInLedgerTotals = (entry) => !entry.pendingInvoiceDraft && !entry.missingReceipt;

/**
 * Known conversion rates, as units of the currency per 1 EUR: the rate
 * Finance used for a row, or the one a row's booked EUR amount implies.
 */
function knownRates(group, financeEntriesById) {
  const rates = [];
  const add = (currency, rate, date) => {
    if (currency !== "EUR" && positive(rate)) rates.push({ currency, rate: Number(rate), time: Date.parse(date || "") || 0 });
  };
  for (const finance of financeEntriesById.values()) {
    add(currencyOf(finance), finance?.rate, finance?.rateDate || finance?.transactionDate);
  }
  for (const entry of group.entries) {
    const amount = positive(entry.amount), booked = positive(entry.amountEur);
    if (amount && booked) add(currencyOf(entry), amount / booked, entry.transactionDate);
  }
  return rates;
}

function nearestRate(rates, currency, date) {
  const time = Date.parse(date || "") || 0;
  let best = null;
  for (const candidate of rates) {
    if (candidate.currency !== currency) continue;
    const distance = Math.abs(candidate.time - time) / DAY_MS;
    if (!best || distance < best.distance) best = { rate: candidate.rate, distance };
  }
  return best?.rate ?? null;
}

/**
 * Signed EUR value of a row: its own EUR amount, else what Finance converted
 * it to, else its amount at the nearest known rate for its currency.
 */
function grossEur(entry, financeEntry, rates) {
  const own = eurValue(entry);
  if (own !== null) return own;
  const original = originalValue(entry);
  if (original === null) return null;
  const sign = original < 0 ? -1 : 1;
  const converted = positive(financeEntry?.eur);
  if (converted) return sign * converted;
  const rate = nearestRate(rates, currencyOf(entry), entry.transactionDate);
  return rate ? cents(original / rate) / 100 : null;
}

/** One displayed row: an allocation child, or the entry itself. */
function displayedRows(entry, financeEntriesById) {
  if (entry.reconciliationOnly) return [{ entry, finance: null, vat: 0 }];
  const allocations = Array.isArray(entry.allocations) ? entry.allocations : [];
  if (allocations.length) {
    return allocations.map((allocation) => {
      const child = allocationLedgerEntry(entry, allocation);
      return { entry: child, finance: child, vat: ledgerVatEur(child) ?? 0 };
    });
  }
  const finance = financeEntriesById.get(entry.id);
  // A pending draft has no Finance entry yet: its VAT is the parsed invoice's.
  const vat = ledgerVatEur(finance) ?? (entry.pendingInvoiceDraft ? ledgerVatEur(entry) : null) ?? 0;
  return [{ entry, finance, vat }];
}

/**
 * What the Net and VAT columns add up to in EUR, over every displayed row.
 * `unconverted` counts foreign rows no rate is known for; they are the only
 * rows a total can miss.
 */
export function monthTotals(group, financeEntriesById = new Map()) {
  const rates = knownRates(group, financeEntriesById);
  let net = 0, vat = 0, rows = 0, unconverted = 0;
  for (const entry of group.entries) {
    for (const row of displayedRows(entry, financeEntriesById)) {
      rows += 1;
      const gross = grossEur(row.entry, row.finance, rates);
      if (gross === null) {
        unconverted += 1;
        continue;
      }
      const rowVat = cents(Math.abs(row.vat));
      net += cents(gross) - Math.sign(gross || 1) * rowVat;
      vat += rowVat;
    }
  }
  return { rows, unconverted, net: net / 100, vat: vat / 100 };
}

export function monthTotalsRowMarkup(group, financeEntriesById, e) {
  const t = monthTotals(group, financeEntriesById);
  const missing = t.unconverted
    ? html`<span class="bk-month__totals-missing">${t.unconverted} ${t.unconverted === 1 ? "row" : "rows"} without a EUR rate</span>`
    : "";
  return html`<tr class="bk-month__column-totals">
      <th colspan="2" scope="row" data-month-total="${e(group.month)}">
        <span class="bk-month__totals-label">Total<span class="bk-month__totals-unit"> net</span></span>${missing}
      </th>
      <td class="bk-col-money bk-col-eur${amountClass(t.net)}" title="Net column total in EUR">${e(formatAmount(t.net, "EUR").replace(/^-/, "−"))}</td>
      <td class="bk-col-vat" title="VAT column total in EUR"><span class="bk-month__totals-unit">VAT </span>${e(formatAmount(t.vat, "EUR"))}</td>
      <td colspan="${COLUMN_COUNT - 5}" class="bk-month__totals-spacer"></td>
      <td class="bk-col-review"></td>
    </tr>`;
}
