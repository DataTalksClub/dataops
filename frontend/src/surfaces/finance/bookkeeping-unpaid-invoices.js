// Forwarded invoices that reconciliation recorded as not paid in the month
// they are dated in. An invoice belongs to the month it is paid in, so such
// a draft is no transaction of its invoice month: the table and its Total
// row leave it out. Until it is paid it is listed once, in one closed
// section under the month being worked on (the current month, or the month
// a deferral names while that month is still ahead). Verified with a paid
// date it becomes an ordinary row of that month and leaves the list. A
// charge and its full refund that both never moved money are no debt: the
// pair is in no month view and stays in Forwarded invoices.
import { recordLayout } from "../../core/record.js";
import { html } from "./shared.js";
import { invoicePath } from "./invoice-record.js";
import { cashDate, ledgerDate, monthLabel, monthOf } from "./bookkeeping-format.js";
import { amountClass, eurValue, isSupplierCreditEntry, originalValue, rowDescription, signedAmount } from "./bookkeeping-ledger.js";
import { reviewRowId } from "./bookkeeping-review.js";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const ROW_PREFIX = "ledger:";
// The review endpoint answers for twelve months at once: the lens and eleven before it.
const MAX_EARLIER_MONTHS = 11;

/** A draft its month's review state holds as reviewed by an unpaid or deferred decision. */
export const isUnpaidInvoiceDraft = (entry, reviewOf) =>
  Boolean(entry?.pendingInvoiceDraft && reviewOf(reviewRowId(entry))?.disposition);

/**
 * A charge and its full refund, both recorded as not paid: the same
 * counterparty, day, currency and amount, one of them a supplier credit.
 * Returns the ids of the drafts in such pairs.
 */
export function reversedPairIds(drafts, reviewOf) {
  const open = new Map();
  const reversed = new Set();
  for (const entry of drafts) {
    if (!isUnpaidInvoiceDraft(entry, reviewOf)) continue;
    const amount = Number(entry.amount);
    if (!Number.isFinite(amount) || amount === 0) continue;
    const credit = isSupplierCreditEntry(entry);
    const key = [String(entry.counterparty || "").trim().toLowerCase(), cashDate(entry), String(entry.currency || "EUR").toUpperCase(), Math.abs(amount).toFixed(2)].join("|");
    const waiting = open.get(`${key}|${credit ? "charge" : "credit"}`);
    if (waiting?.length) {
      reversed.add(entry.id).add(waiting.shift().id);
    } else {
      const own = `${key}|${credit ? "credit" : "charge"}`;
      open.set(own, [...(open.get(own) || []), entry]);
    }
  }
  return reversed;
}

/**
 * The earlier months whose drafts a month may carry: only the current month
 * or a later one lists invoices that are still open.
 */
export function carriedPeriods(drafts, lens, workingMonth) {
  if (!MONTH.test(lens) || lens < workingMonth) return [];
  return [...new Set(drafts.map(monthOf).filter((month) => MONTH.test(month) && month < lens))].sort().slice(-MAX_EARLIER_MONTHS);
}

/** The decision a reconciliation month recorded for a draft: its reason, evidence and deferral month. */
function recordedDecision(monthViews, entry, kind) {
  const month = monthOf(entry);
  for (const value of monthViews || []) {
    const view = value?.month || value;
    const decision = view?.invoiceDispositions?.[`${ROW_PREFIX}${entry.invoiceDraftId}`];
    if (decision && (decision.reportPeriod || view.period) === month && decision.kind === kind) return decision;
  }
  return null;
}

/**
 * The open invoices a month lists. `drafts` are all pending drafts, whatever
 * their month; each is listed in exactly one month.
 */
export function openInvoiceRows({ drafts = [], reviewOf = () => null, monthViews = [], lens = "", workingMonth = "" }) {
  if (!MONTH.test(lens)) return [];
  const rows = [];
  const reversed = reversedPairIds(drafts, reviewOf);
  for (const entry of drafts) {
    if (!isUnpaidInvoiceDraft(entry, reviewOf) || reversed.has(entry.id)) continue;
    const kind = reviewOf(reviewRowId(entry)).disposition;
    const month = monthOf(entry);
    const decision = recordedDecision(monthViews, entry, kind);
    const target = kind === "deferred" && MONTH.test(decision?.targetPeriod || "") ? decision.targetPeriod : "";
    const listed = target > workingMonth ? target : month > workingMonth ? month : workingMonth;
    if (listed !== lens) continue;
    rows.push({
      id: String(entry.invoiceDraftId), date: cashDate(entry), counterparty: entry.counterparty,
      description: rowDescription(entry), value: originalValue(entry) ?? eurValue(entry), currency: entry.currency,
      state: target ? `Deferred to ${monthLabel(target)}` : `Not paid in ${monthLabel(month)}`,
      reason: decision?.reason || "", evidence: decision?.evidence || "",
    });
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id, undefined, { numeric: true }));
}

function rowMarkup(row, e) {
  const detail = [row.reason, row.evidence ? `Evidence: ${row.evidence}` : ""].filter(Boolean).join("\n");
  return html`<li class="bk-unpaid__row row-click" data-unpaid-invoice="${e(row.id)}">
      <time class="bk-unpaid__date" datetime="${e(row.date)}">${e(ledgerDate(row.date))}</time>
      <a class="bk-who bk-unpaid__who" href="${e(invoicePath(row.id))}" data-open-invoice-review="${e(row.id)}"
        ><span class="bk-who__name">${e(row.counterparty)}</span
        >${row.description ? html`<span class="bk-who__what" title="${e(row.description)}">${e(row.description)}</span>` : ""}</a>
      <span class="bk-unpaid__amount${amountClass(row.value)}">${e(signedAmount(row.value, row.currency))}</span>
      <span class="bk-unpaid__state">${e(row.state)}</span>
      ${row.reason ? html`<span class="bk-unpaid__reason" title="${e(detail)}">${e(row.reason)}</span>` : ""}
    </li>`;
}

/** One closed section under the page; nothing when no invoice is open. */
export function openInvoicesMarkup(rows, { open = false, e }) {
  if (!rows.length) return "";
  return recordLayout.disclosureMarkup({
    className: "bk-unpaid",
    attributes: "data-unpaid-invoices",
    title: "Invoices not paid yet",
    meta: `${rows.length} ${rows.length === 1 ? "invoice" : "invoices"}`,
    open,
    bodyHtml: html`<ul class="bk-unpaid__list">${rows.map((row) => rowMarkup(row, e)).join("")}</ul>`,
  });
}

/**
 * The open invoices of the page: reads the reconciliation months of earlier
 * drafts for their decisions, keeps the section's open state across renders,
 * and takes the unpaid drafts out of the rows the table shows.
 */
export function createOpenInvoices({ ledger, request, workApiUrl, cache, getLens, getDrafts, getWorkingMonth, reviewOf, render, e }) {
  let open = false;
  let generation = 0;
  ledger.addEventListener("toggle", (event) => {
    if (event.target?.matches?.("[data-unpaid-invoices]")) open = event.target.open;
  }, true);
  const periods = () => carriedPeriods(getDrafts(), getLens(), getWorkingMonth());
  return {
    periods,
    async refresh() {
      const mine = ++generation;
      const missing = periods().filter((period) => !cache.has(period));
      if (!missing.length) return;
      await Promise.all(missing.map(async (period) => {
        try {
          cache.set(period, await request(workApiUrl(`/api/reconcile/months/${encodeURIComponent(period)}`)));
        } catch {
          // Without its month the invoice is listed without the recorded reason.
        }
      }));
      if (mine === generation) render();
    },
    tableRows: (rows) => rows.filter((entry) => !isUnpaidInvoiceDraft(entry, reviewOf)),
    markup: () => openInvoicesMarkup(openInvoiceRows({
      drafts: getDrafts(), reviewOf, monthViews: [...cache.values()], lens: getLens(), workingMonth: getWorkingMonth(),
    }), { open, e }),
  };
}
