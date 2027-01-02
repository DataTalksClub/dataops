import { html } from "./shared.js";
import { formatAmount } from "./bookkeeping-format.js";

// A display row can be a draft, a missing receipt or one part of a payment.
// Use the booked month returned by Finance, independent of visible rows.
export function monthTotalsRowMarkup(month, totals, e) {
  const values = totals ? [
    ["Income", totals.incomeNetOfVat],
    ["Expenses after credits", totals.expensesNetOfVat],
    ["Profit", totals.netProfitExVat],
  ].map(([label, amount]) => html`<span>${label} <strong>${e(formatAmount(amount))}</strong></span>`).join("") : "";
  return html`<tr class="bk-month__column-totals">
    <th colspan="9" scope="row" data-month-total="${e(month)}">
      <div class="bk-month__summary">
        <span class="bk-month__totals-label">Booked · excl. VAT</span>
        ${values || "Totals unavailable"}
        ${totals?.unconvertedCount ? html`<span>${totals.unconvertedCount} without EUR conversion</span>` : ""}
      </div>
    </th>
  </tr>`;
}
