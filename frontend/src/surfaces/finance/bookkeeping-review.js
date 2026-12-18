// The review state of the months on screen. The server decides which rows
// are pending review, reviewed or exempt and which expenses lack a category
// (GET /api/bookkeeping/review); the table marks exactly those rows, and the
// month's accountant outputs are refused until none is left.
import { html } from "./shared.js";
import { ledgerDate, monthLabel } from "./bookkeeping-format.js";
import { askToConfirm } from "./record-confirm.js";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The months whose review state a lens shows: its month, or the twelve of its year. "All records" shows none. */
export function reviewPeriodsFor(lens) {
  if (MONTH.test(String(lens))) return [lens];
  if (/^\d{4}$/.test(String(lens))) return Array.from({ length: 12 }, (_, index) => `${lens}-${String(index + 1).padStart(2, "0")}`);
  return [];
}

const rowsText = (count) => `${count} ${count === 1 ? "row" : "rows"}`;

/** "3 rows pending review, 5 rows without a category": the same words the server and the CLI use. */
export function notReadyReasons(state) {
  return [
    state?.pending ? `${rowsText(state.pending)} pending review` : "",
    state?.unclassified ? `${rowsText(state.unclassified)} without a category` : "",
  ].filter(Boolean).join(", ");
}

export function notReadyMessage(state) {
  return `${monthLabel(state.period)} cannot be exported yet: ${notReadyReasons(state)}.`;
}

export const isBlockingRow = (row) => Boolean(row) && (row.review === "pending" || row.classified === false);

/** The posted rows a person can mark reviewed as they are. */
export function markableRowIds(state) {
  return (state?.rows || []).filter((row) => row.kind === "transaction" && row.review === "pending").map((row) => row.id);
}

/** The id the review state uses for a table entry. */
export function reviewRowId(entry) {
  if (entry?.pendingInvoiceDraft) return `invoice-draft:${entry.invoiceDraftId}`;
  if (entry?.reconciliationOnly) return `statement:${entry.bankKey}`;
  return String(entry?.id || "");
}

const RING = '<circle cx="8" cy="8" r="5.5"/>';
const svg = (paths, width = "1.4") => `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="${width}">${paths}</svg>`;
const icon = {
  pending: svg(RING),
  // The ring of a row that can be marked shows its tick on hover and focus.
  mark: svg(`${RING}<path class="bk-review-mark__tick" d="M5.6 8.2 7.3 9.9 10.4 6.3" stroke-linecap="round" stroke-linejoin="round"/>`),
  reviewed: svg('<path d="M3.5 8.5 6.5 11.5 12.5 4.5" stroke-linecap="round" stroke-linejoin="round"/>', "1.6"),
};

// An invoice draft is reviewed by verifying it, so its state is said in a
// word. A draft recorded as not paid in its month is not in the table at all
// (bookkeeping-unpaid-invoices.js).
const isOpenDraft = (row) => row?.review === "pending" && row.kind === "invoice-draft";

/**
 * The Review cell, one form per state on every kind of row: a ring while the
 * row waits (the button that marks a posted row), a check once it is
 * reviewed, a label where the state has to be read, nothing for a row that
 * needs no review.
 */
export function reviewCellMarkup(row, entry, e) {
  const cell = (content = "") => html`<td class="bk-col-review">${content}</td>`;
  if (!row) return cell();
  if (isOpenDraft(row))
    return cell('<span class="dk-badge bk-review-label" data-review-state="draft" title="Unverified invoice draft: open it to review">Draft</span>');
  if (row.review === "pending" && row.kind === "transaction")
    return cell(html`<button type="button" class="dk-icon-button dk-icon-button--sm bk-review-mark" data-review-state="pending" data-mark-reviewed="${e(row.id)}"
        aria-label="Mark ${e(entry?.counterparty || "this row")} reviewed" title="Mark reviewed">${icon.mark}</button>`);
  if (row.review === "pending") {
    const needs = row.needs || "Nobody has marked this row reviewed yet";
    return cell(html`<span class="bk-review-glyph" data-review-state="pending" role="img"
        aria-label="Pending review: ${e(needs)}" title="${e(needs)}">${icon.pending}</span>`);
  }
  if (row.review !== "reviewed") return cell();
  const day = String(row.reviewedAt || "").slice(0, 10);
  return cell(html`<span class="bk-review-glyph bk-review-glyph--reviewed" data-review-state="reviewed" role="img"
      aria-label="Reviewed" title="${e(day ? `Reviewed ${ledgerDate(day)}` : "Reviewed")}">${icon.reviewed}</span>`);
}

/**
 * What the row itself says on a phone, where the Review cell holds only the
 * ring or the check and the Category column is hidden.
 */
export function reviewPhoneChips(row) {
  if (!row) return "";
  return `${isOpenDraft(row) ? '<span class="dk-badge bk-review-label bk-review-chip" data-review-chip="draft">Draft</span>' : ""}${row.classified === false
    ? '<span class="dk-badge dk-badge--warning bk-review-chip" data-review-chip="unclassified">No category</span>' : ""}`;
}

/** The row classes the table and "Show rows" use. */
export function reviewRowClass(row) {
  if (!row) return "";
  return `${row.review === "pending" ? " is-pending-review" : ""}${row.classified === false ? " is-uncategorised" : ""}`;
}

/**
 * The line above a month's table while it cannot be exported: what is left,
 * the way to those rows, and one explicit step for the rows that need
 * nothing but a mark. A month that is ready shows nothing.
 */
export function reviewBarMarkup(state, e) {
  if (!state || state.ready) return "";
  const markable = markableRowIds(state).length;
  return html`<div class="bk-review" data-review-bar>
      <p class="bk-review__text" data-review-summary><strong>Not ready to export</strong>${e(notReadyReasons(state))}</p>
      <div class="bk-review__actions">
        <button type="button" class="dk-button dk-button--secondary dk-button--sm" data-review-show>Show rows</button>
        ${markable ? html`<button type="button" class="dk-button dk-button--secondary dk-button--sm" data-review-mark-all>Mark ${rowsText(markable)} reviewed</button>` : ""}
      </div>
    </div>`;
}

/** The record's own words for its review, for the Details list. */
export function reviewFact(row) {
  if (!row || row.review === "exempt") return "";
  if (row.review === "pending") return "Pending";
  const day = String(row.reviewedAt || "").slice(0, 10);
  return day ? `Reviewed ${ledgerDate(day)}` : "Reviewed";
}

/**
 * Holds the review state of the lens' months and performs the review
 * actions. `onChange` runs whenever the state on screen is replaced.
 */
export function createBookkeepingReview({ request, workApiUrl, getLens, onChange, getEarlierPeriods = () => [] }) {
  let states = new Map();
  let generation = 0;
  const url = (path) => workApiUrl(`/api/bookkeeping/review${path}`);

  async function refresh() {
    const mine = ++generation;
    const periods = reviewPeriodsFor(getLens());
    if (!periods.length) {
      states = new Map();
      onChange();
      return;
    }
    try {
      const result = periods.length === 1
        ? { items: [await request(url(`?period=${encodeURIComponent(periods[0])}`))] }
        : await request(url(`?periods=${encodeURIComponent(periods.join(","))}`));
      if (mine !== generation) return;
      states = new Map((result.items || []).map((state) => [state.period, state]));
    } catch {
      if (mine !== generation) return;
      states = new Map();
    }
    onChange();
    // A month also carries the open invoices of earlier months: their state
    // is read after the month's own, which the page shows first.
    const earlier = periods.length === 1 ? getEarlierPeriods().filter((period) => !states.has(period)) : [];
    if (!earlier.length) return;
    try {
      const result = await request(url(`?periods=${encodeURIComponent(earlier.join(","))}`));
      if (mine !== generation) return;
      states = new Map([...states, ...(result.items || []).map((state) => [state.period, state])]);
      onChange();
    } catch {
      // Without them the month shows its own rows only.
    }
  }

  async function change(action, period, ids) {
    const result = await request(url(`/${action}`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ period, ids }),
    });
    generation += 1;
    states = new Map(states).set(period, result.state);
    onChange();
    return result;
  }

  return {
    refresh,
    stateFor: (period) => states.get(period) || null,
    rowOf(id) {
      for (const state of states.values()) {
        const row = state.rows.find((candidate) => candidate.id === id);
        if (row) return row;
      }
      return null;
    },
    periodOf(id) {
      for (const state of states.values()) if (state.rows.some((row) => row.id === id)) return state.period;
      return "";
    },
    mark: (period, ids) => change("mark", period, ids),
    undo: (period, ids) => change("undo", period, ids),
  };
}

/**
 * The review controls of the page: the mark on a row, the month's "Mark N
 * rows reviewed", "Show rows", and the refusal an export answers with.
 */
export function mountBookkeepingReviewActions({
  surface, ledger, status, review, getLens, showLedger, escapeHtml, safeAction,
  confirm = askToConfirm, documentRef = globalThis.document,
}) {
  // Brings the rows that keep the month from being exported into view and
  // keeps them set apart until the month is ready or another one is opened.
  function showBlockingRows() {
    showLedger();
    ledger.dataset.reviewFocus = "";
    const first = ledger.querySelector(".bk-row.is-pending-review, .bk-row.is-uncategorised");
    first?.scrollIntoView?.({ block: "center" });
    first?.querySelector("a, button, select")?.focus?.({ preventScroll: true });
  }
  function refuseExport(message) {
    status.innerHTML = html`${escapeHtml(message)} <button type="button" class="bk-status__action" data-review-show>Show them</button>`;
  }
  async function markReviewed(ids, period = review.periodOf(ids[0]) || getLens()) {
    const result = await review.mark(period, ids);
    status.textContent = result.changed === 1 ? "Marked reviewed." : `${result.changed} rows marked reviewed.`;
  }
  async function unmarkReviewed(id) {
    await review.undo(review.periodOf(id) || getLens(), [id]);
    status.textContent = "Set back to pending review.";
  }
  // One explicit step for the rows that need nothing but a mark: it names
  // how many, asks first, and sends exactly the rows the month lists.
  async function markAllReviewed() {
    const lens = getLens();
    const state = review.stateFor(lens);
    const ids = markableRowIds(state);
    if (!ids.length) return;
    const left = state.pending - ids.length;
    const checked = `This records that you checked ${ids.length === 1 ? "this row" : "each of these rows"} of ${monthLabel(lens)}.`;
    const rest = left === 1 ? " 1 more row needs something first (an invoice to verify or a receipt to attach) and stays pending."
      : left ? ` ${left} more rows need something first (an invoice to verify or a receipt to attach) and stay pending.` : "";
    const confirmed = await confirm({
      documentRef,
      title: `Mark ${rowsText(ids.length)} reviewed?`,
      message: `${checked}${rest}`,
      confirmLabel: `Mark ${rowsText(ids.length)} reviewed`,
      confirmVariant: "primary",
    });
    if (confirmed) await markReviewed(ids, lens);
  }
  surface.addEventListener("click", (event) => {
    if (event.target.closest("[data-review-show]")) return showBlockingRows();
    const marked = event.target.closest("[data-mark-reviewed]");
    if (marked && ledger.contains(marked)) {
      marked.disabled = true;
      return void safeAction(() => markReviewed([marked.dataset.markReviewed]), "Could not mark the row reviewed")
        .then(() => { marked.disabled = false; });
    }
    if (event.target.closest("[data-review-mark-all]")) void safeAction(markAllReviewed, "Could not mark the rows reviewed");
  });
  return { markReviewed, unmarkReviewed, refuseExport, showBlockingRows };
}
