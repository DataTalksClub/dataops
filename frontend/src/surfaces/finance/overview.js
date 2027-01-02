// Finance overview: one annual report on a three-column grid. The year first
// (profit and owner pay, taxes paid by type, the VAT position), then what is
// ahead for the running year (tax still to pay, what is safe to withdraw, the
// next debits), then the months: two charts and one table whose columns
// reconcile left to right. A finished year shows actuals only (assessed per
// Bescheid, paid, refunded) and never an estimate. Every figure is said once
// and comes from GET /api/finance/summary, which also powers
// `dataops finance summary`. Pure markup helpers are exported for tests.
import { html } from "./shared.js";
import { cashChartMarkup, chartSlots } from "./overview-charts.js";
import { recordLayout } from "../../core/record.js";

export { cashChartMarkup, chartSlots };

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const YEAR = /^\d{4}$/;

export function bookkeepingMonthUrl(month) {
  if (!MONTH.test(month)) return "";
  return `/bookkeeping?${new URLSearchParams({ month })}`;
}

export function periodFromParams(params, today) {
  const year = params.get("year") || "";
  return { year: YEAR.test(year) ? year : today.slice(0, 4) };
}

export function formatEur(value, { sign = false } = {}) {
  if (value === null || value === undefined) return "–";
  const rounded = Math.round(Number(value) * 100) / 100 || 0;
  const text = Math.abs(rounded).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (rounded < 0) return `−${text}`;
  return sign && rounded > 0 ? `+${text}` : text;
}

/** An amount that is subtracted in the register it sits in. */
const minus = (value) => formatEur(-Number(value || 0));

function berlinToday() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

const headRow = (labels) => html`<thead><tr>${labels.map((label, i) => html`<th scope="col"${i ? ' class="fin-num"' : ""}>${label}</th>`).join("")}</tr></thead>`;

const longMonth = (month) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", timeZone: "UTC" });

/** A year is finished once it is assessed (stored Bescheid) or simply over. */
export function isFinishedYear(summary, today) {
  return Boolean(summary.taxReturn?.closed) || Number(summary.period.label) < Number(today.slice(0, 4));
}

/** Months worth showing: never a future month; the running month is flagged. */
export function shownMonths(summary, today) {
  const current = today.slice(0, 7);
  return summary.months
    .filter((m) => !m.future && m.month <= current)
    .map((m) => ({ ...m, inProgress: m.month === current }));
}

/** Nothing was booked for the year and no assessment or refund belongs to it. */
export function isEmptyYear(summary) {
  return !summary.totals.entryCount && !summary.taxReturn && !(summary.taxRefunds || []).length;
}

/** The period, its state and the currency, once for the whole page. */
export function statusLine(summary, today) {
  const year = summary.period.label;
  if (summary.taxReturn?.closed) return `${year} · closed · assessed per Bescheid · EUR`;
  if (isFinishedYear(summary, today)) return `${year} · finished · actual figures · EUR`;
  const current = today.slice(0, 7);
  return current.startsWith(year) ? `${year} · in progress · through ${longMonth(current)} · EUR` : `${year} · EUR`;
}

const row = (label, value, attr = "") => html`<div class="fin-reg__row"><dt>${label}</dt><dd${attr ? ` ${attr}` : ""}>${value}</dd></div>`;

const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Secondary material under a block: one closed row that names what is inside and how much. */
function disclosure(title, meta, attributes, bodyHtml) {
  return html`<div class="dk-disclosures fin-disclosures">${recordLayout.disclosureMarkup({ title, meta, attributes, bodyHtml })}</div>`;
}

/**
 * One figure block: a label, the lead figure, and the few rows the figure is
 * made of or goes with. The label names the basis once; nothing under it
 * restates it.
 */
function figure({ id, label, basis = "", value, state = "", attr = "", rows = "", extra = "", size = "" }) {
  return html`<section class="fin-fig${size ? ` fin-fig--${size}` : ""}" aria-labelledby="${id}">
      <h2 id="${id}" class="fin-fig__label">${label}${basis ? html` <span class="fin-fig__basis">${basis}</span>` : ""}</h2>
      <p class="fin-fig__value"><span ${attr}>${value}</span>${state ? html` <span class="fin-fig__state">${state}</span>` : ""}</p>
      ${rows ? html`<dl class="fin-reg">${rows}</dl>` : ""}${extra}
    </section>`;
}

/** Profit with its two operands, and what the owner took out of it. */
export function profitMarkup(summary) {
  const t = summary.totals;
  return html`<div class="fin-col fin-col--profit">
      ${figure({ id: "fin-profit-heading", label: "Profit", basis: "excl. VAT", value: formatEur(t.netProfitExVat), attr: "data-fin-profit",
        rows: row("Income", formatEur(t.incomeNetOfVat), "data-fin-income") + row("Expenses", minus(t.expensesNetOfVat), "data-fin-expenses") })}
      ${figure({ id: "fin-owner-heading", label: "Owner pay", value: formatEur(t.ownerPay), attr: "data-fin-owner-pay" })}
    </div>`;
}

const UNNAMED_TAX_PAYMENT = "Tax office payment";

/** Rows of the payments counted under "other": each named by its purpose, as Bookkeeping names them. */
function otherTaxRows(summary) {
  const t = summary.totals;
  if (!t.otherTaxes) return [];
  const named = (summary.otherTaxPayments || []).filter((p) => p.eur);
  if (!named.length) return [[UNNAMED_TAX_PAYMENT, t.otherTaxes]];
  return named.map((p) => [p.purpose || UNNAMED_TAX_PAYMENT, p.eur]);
}

const taxRow = (label, cells, attr = "") => html`<tr${attr ? ` ${attr}` : ""}><th scope="row">${label}</th>${cells
  .map((v) => html`<td class="fin-num">${v === null ? "" : typeof v === "string" ? v : formatEur(v)}</td>`).join("")}</tr>`;

/**
 * Taxes for the year, in their one place on the page. An open year leads with
 * the total actually paid and lists it by type; only payments count, and a
 * refund is never a negative tax. A closed year shows the official numbers:
 * assessed per Bescheid, paid, and the refund that belongs to that tax year.
 */
export function taxesMarkup(summary, e) {
  const t = summary.totals;
  const year = e(summary.period.label);
  const official = summary.taxReturn;
  if (official) {
    const a = official.assessed, p = official.paid;
    const assessed = a.incomeTax + a.soli + a.tradeTax;
    const assessedTotal = assessed + a.vat;
    const paidTotal = p.incomeTax + p.soli + p.tradeTax + p.vat;
    const balance = (owed, paid) => formatEur(owed - paid, { sign: true });
    const carried = (official.offsets || []).filter((o) => o.amount).map((o) => html`<tr data-fin-official-carried><th scope="row">Carried to ${e(o.target)}</th>
          <td></td><td class="fin-num">${formatEur(o.amount)}</td><td></td></tr>`).join("");
    return html`<section class="fin-fig fin-col fin-col--taxes" aria-labelledby="fin-taxes-heading">
      <h2 id="fin-taxes-heading" class="fin-fig__label">Taxes assessed <span class="fin-fig__basis">income tax, Soli and trade tax</span></h2>
      <p class="fin-fig__value"><span data-fin-taxes-total>${formatEur(assessed)}</span></p>
      <div class="fin-table-wrap"><table class="fin-table fin-table--official">
        ${headRow(["", "Assessed", "Paid", "Balance"])}
        <tbody>
          ${taxRow("Income tax", [a.incomeTax, p.incomeTax, balance(a.incomeTax, p.incomeTax)], "data-fin-official-income-tax")}
          ${taxRow("Solidarity surcharge", [a.soli, p.soli, balance(a.soli, p.soli)], "data-fin-official-soli")}
          ${taxRow("Trade tax", [a.tradeTax, p.tradeTax, balance(a.tradeTax, p.tradeTax)], "data-fin-official-trade-tax")}
          ${taxRow("VAT", [a.vat, p.vat, balance(a.vat, p.vat)], "data-fin-official-vat")}
          ${taxRow("TK health insurance", [null, t.healthInsurance, null], 'data-fin-tax="health-insurance"')}
        </tbody>
        <tfoot>
          ${taxRow("Total with VAT", [assessedTotal, paidTotal, balance(assessedTotal, paidTotal)], "class=\"fin-table__total\" data-fin-official-balance")}
          <tr data-fin-official-refund><th scope="row">Refunded for ${year}${official.refundedOn
          ? html` <span class="fin-muted">paid out ${e(official.refundedOn)}</span>` : ""}</th>
          <td></td><td class="fin-num">${formatEur(official.refunded)}</td><td></td></tr>
          ${carried}
        </tfoot>
      </table></div>
      ${refundsMarkup(summary, e)}
      ${disclosure("Documents these figures come from", plural(official.sources.length, "document"), "data-fin-official-sources",
        html`${official.notes?.length ? html`<ul class="fin-list">${official.notes.map((note) => html`<li>${e(note)}</li>`).join("")}</ul>` : ""}
        <ul class="fin-list">${official.sources.map((source) => html`<li>${e(source)}</li>`).join("")}</ul>`)}
    </section>`;
  }
  const lines = [
    ["Income tax + Soli", t.incomeTax, "income-tax"],
    ["Trade tax", t.tradeTax, "trade-tax"],
    ["TK health insurance", t.healthInsurance, "health-insurance"],
    ...otherTaxRows(summary).map(([label, value]) => [e(label), value, "other"]),
  ];
  return html`<div class="fin-col fin-col--taxes">${figure({
    id: "fin-taxes-heading", label: "Taxes paid", value: formatEur(t.taxesTotal), attr: 'data-fin-taxes-total data-fin-tax="total"',
    rows: lines.map(([label, value, key]) => row(label, formatEur(value), `data-fin-tax="${key}"`)).join(""),
    extra: refundsMarkup(summary, e),
  })}</div>`;
}

/**
 * The VAT position, separate from taxes paid because VAT is never a cost:
 * VAT charged on income minus VAT on expenses minus what already went to the
 * tax office. Positive is still owed, negative was paid beyond the year's VAT.
 */
export function vatMarkup(summary, e) {
  const t = summary.totals;
  const year = e(summary.period.label);
  if (!t.outputVat && !t.inputVat && !t.vatPaid && !t.vatRefunded) {
    return html`<div class="fin-col fin-col--vat"><section class="fin-fig" aria-labelledby="fin-vat-heading" data-fin-vat>
      <h2 id="fin-vat-heading" class="fin-fig__label">VAT position</h2>
      <p class="fin-fig__value fin-fig__value--none" data-fin-vat-none>No VAT in ${year}</p>
    </section></div>`;
  }
  const position = Number(t.vatOutstanding) || 0;
  const state = position > 0 ? "owed to the tax office" : position < 0 ? "overpaid, due back" : "settled";
  return html`<div class="fin-col fin-col--vat" data-fin-vat>${figure({
    id: "fin-vat-heading", label: "VAT position", value: formatEur(Math.abs(position)), state, attr: "data-fin-vat-position",
    rows: row("Charged on income", formatEur(t.outputVat), "data-fin-vat-charged")
      + row("Paid on expenses", minus(t.inputVat), "data-fin-vat-deductible")
      + row("Paid to the tax office", minus(t.vatPaid), "data-fin-vat-paid")
      + (t.vatRefunded ? row("Tax office refund", formatEur(t.vatRefunded, { sign: true }), "data-fin-vat-refunded") : ""),
  })}</div>`;
}

/** Refund payments that belong to this tax year, on demand, with the bank date they arrived on. */
export function refundsMarkup(summary, e) {
  const refunds = summary.taxRefunds || [];
  if (!refunds.length) return "";
  const sum = refunds.reduce((total, r) => total + (r.eur || 0), 0);
  return disclosure(`Refunds for ${summary.period.label}`, `${formatEur(sum)} · ${plural(refunds.length, "payment")}`, "data-fin-refunds", html`
      <div class="fin-table-wrap"><table class="fin-table">
        ${headRow(["Received", "Amount"])}
        <tbody>${refunds.map((r) => html`<tr>
          <th scope="row">${MONTH.test(r.month) ? html`<a href="${e(bookkeepingMonthUrl(r.month))}">${e(r.date)}</a>` : e(r.date)}
            <span class="fin-muted">${e(r.counterparty)}</span></th>
          <td class="fin-num">${formatEur(r.eur)}</td></tr>`).join("")}</tbody>
      </table></div>`);
}

const skeleton = () => html`<div class="fin-skeleton" aria-hidden="true"><span class="dk-skeleton"></span><span class="dk-skeleton"></span><span class="dk-skeleton"></span></div>`;

/** The running year's second row: the rough estimate and the next debits fill it when they arrive. */
export function aheadMarkup() {
  return html`<div class="fin-row fin-row--ahead" data-fin-ahead>
      <div class="fin-ahead__plan" data-fin-estimate><div class="fin-ahead__plan-body" data-fin-estimate-body>${skeleton()}${skeleton()}</div></div>
      <div class="fin-col fin-col--debits" data-fin-upcoming>${skeleton()}</div>
    </div>`;
}

/**
 * Running year only: the tax still to pay (expected minus paid) and what is
 * safe to withdraw (the account balance minus that tax). The balance carries
 * its statement date, because an old balance changes what the figure means.
 */
export function taxEstimateMarkup(est, e) {
  if (est.assessment) return "";
  const year = e(String(est.year));
  const ahead = est.remaining < 0;
  const balance = est.planning.businessBalance || {};
  const asOf = (balance.accounts || []).map((a) => String(a.asOf || "").slice(0, 10)).filter(Boolean).sort()[0] || "";
  const known = est.planning.safeToWithdrawEur !== null && est.planning.safeToWithdrawEur !== undefined;
  const balanceRow = balance.totalEur === null || balance.totalEur === undefined ? ""
    : row(html`Account balance${asOf ? html` <span class="fin-reg__state" data-fin-balance-as-of>as of ${e(asOf)}</span>` : ""}`,
      formatEur(balance.totalEur), "data-fin-planning-balance");
  return html`${figure({
      id: "fin-estimate-heading", size: "sm", label: ahead ? "Tax paid ahead" : "Tax still to pay",
      value: formatEur(Math.abs(est.remaining)), attr: "data-fin-est-remaining",
      rows: row(`Expected tax for ${year}`, formatEur(est.totalEstimate), "data-fin-est-total")
        + row("Paid toward it", minus(est.paidTotal), "data-fin-est-paid"),
    })}
    ${figure({
      id: "fin-safe-heading", size: "sm", label: "Safe to withdraw now",
      value: known ? formatEur(est.planning.safeToWithdrawEur) : html`<span class="fin-muted">needs a bank statement</span>`, attr: "data-fin-planning-safe",
      rows: balanceRow + row("Year-end after tax", formatEur(est.planning.projectedAfterTaxEur), "data-fin-planning-after-tax"),
    })}`;
}

const MONTH_COLUMNS = [
  ["Income", "incomeNetOfVat", "", "profit"], ["− Expenses", "expensesNetOfVat", "", "profit"], ["= Profit", "netProfitExVat", "sign", "profit"],
  ["Taxes", "taxesTotal", "", "paid"], ["Owner pay", "ownerPay", "", "paid"],
  ["Money in", "moneyIn", "", "cash"], ["− Money out", "moneyOut", "", "cash"], ["= Net cash", "net", "sign", "cash"],
];
const MONTH_GROUPS = [["profit", "Excl. VAT", 3], ["paid", "Paid from profit", 2], ["cash", "Cash, incl. VAT, taxes and owner pay", 3]];

/**
 * One row per month that has happened, in three groups that each reconcile
 * on screen: income minus expenses is profit (all excluding VAT); taxes and
 * owner pay are what was paid from that profit; money in minus money out is
 * net cash (cash including VAT, with taxes and owner pay inside money out).
 * The group label states the basis once.
 */
export function monthTableMarkup(summary, e, today = "9999-12-31") {
  const months = shownMonths(summary, today);
  const first = new Set(MONTH_GROUPS.map(([group]) => MONTH_COLUMNS.find((c) => c[3] === group)[1]));
  const cls = (key) => `fin-num${first.has(key) ? " fin-col-group" : ""}`;
  const cells = (r) => MONTH_COLUMNS.map(([, key, mode]) => html`<td class="${cls(key)}">${formatEur(r[key], { sign: mode === "sign" })}</td>`).join("");
  return html`<div class="fin-table-wrap fin-table-wrap--months"><table class="fin-table fin-table--months">
      <caption class="fin-sr">Per month, EUR</caption>
      <thead>
        <tr class="fin-table__groups"><td></td>${MONTH_GROUPS.map(([, label, span]) =>
          html`<th scope="colgroup" colspan="${span}" class="fin-col-group"><span>${label}</span></th>`).join("")}</tr>
        <tr><th scope="col">Month</th>${MONTH_COLUMNS.map(([label, key]) => html`<th scope="col" class="${cls(key)}">${label}</th>`).join("")}</tr>
      </thead>
      <tbody>${months.map((r) => {
        const href = MONTH.test(r.month) ? bookkeepingMonthUrl(r.month) : "";
        const name = html`${e(longMonth(r.month))}`;
        return html`<tr${r.inProgress ? ' class="is-in-progress" data-fin-in-progress' : ""}${href ? " data-fin-bookkeeping-row" : ""}>
        <th scope="row">${href ? html`<a class="fin-table__month-link" data-fin-month-link href="${e(href)}">${name}</a>` : name}${r.inProgress
          ? html` <span class="fin-muted fin-table__state">in progress</span>` : ""}</th>${cells(r)}</tr>`;
      }).join("")}</tbody>
      <tfoot><tr class="fin-table__total" data-fin-year-total><th scope="row">${e(summary.period.label)} total</th>${cells(summary.totals)}</tr></tfoot>
    </table></div>`;
}

const swatch = (kind, label, value, attr) =>
  html`<span class="fin-legend"><span class="fin-legend__${kind}"></span>${label} <span class="fin-legend__value" ${attr}>${value}</span></span>`;

/**
 * The month chart: cash per month. Its legend carries the year's cash
 * figures, so money in, money out and net cash are labelled where they are
 * drawn and said once above the table.
 */
export function chartsMarkup(summary, e, today, { width } = {}) {
  const t = summary.totals;
  const slots = chartSlots(summary, today);
  return html`<div class="fin-charts" data-fin-charts>
      <figure class="fin-chart" data-fin-chart="cash">
        <figcaption class="fin-chart__caption"><span class="fin-chart__title">Cash <span class="fin-fig__basis">incl. VAT, taxes and owner pay</span></span>
          <span class="fin-chart__legend" data-fin-cash>${swatch("swatch fin-legend__swatch--in", "Money in", formatEur(t.moneyIn), "data-fin-money-in")}
          ${swatch("swatch fin-legend__swatch--out", "Money out", formatEur(t.moneyOut), "data-fin-money-out")}
          ${swatch("dot", "Net cash", formatEur(t.net, { sign: true }), "data-fin-net-cash")}</span></figcaption>
        <div data-fin-chart-plot>${cashChartMarkup(slots, e, { width })}</div>
      </figure>
    </div>`;
}

export function activateFinanceMonthlyRow(event, selection = globalThis.getSelection?.()) {
  if (event.defaultPrevented) return false;
  const target = event.target;
  const row = target?.closest?.("tr[data-fin-bookkeeping-row]");
  const link = row?.querySelector?.("[data-fin-month-link]");
  if (!link) return false;

  if (event.detail > 0 && selection && !selection.isCollapsed && selection.toString()) {
    if (target.closest?.("[data-fin-month-link]")) event.preventDefault?.();
    return false;
  }
  if (target.closest?.("[data-fin-month-link],button,input,select,textarea,summary,[contenteditable='true'],[role='button']")) return false;
  if ((event.button !== undefined && event.button !== 0) || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  link.click();
  return true;
}

export function periodControlsMarkup(period, today, e) {
  const currentYear = today.slice(0, 4);
  const year = period.year || currentYear;
  const years = [];
  for (let y = Number(currentYear); y >= 2024; y -= 1) years.push(String(y));
  if (!years.includes(year)) years.push(year);
  years.sort((a, b) => Number(b) - Number(a));
  return html`<div class="dk-tabs dk-tabs--sm fin-period" role="group" aria-label="Year">
      ${years.map((y) => html`<button type="button" class="dk-tab" data-fin-year="${e(y)}" aria-pressed="${y === year}">${e(y)}</button>`).join("")}
    </div>`;
}

const TAX_TYPE = { "income-tax": "Income tax + Soli", "trade-tax": "Trade tax", vat: "VAT", "health-insurance": "Health insurance (TK)", other: "Other" };

/**
 * Next tax and TK auto-debits: the amount due first, the schedule on demand.
 * A balance that does not cover the next 30 days is a state on the figure.
 */
export function upcomingMarkup(u, e) {
  const status = (d) => (d.status === "paid" ? `Paid ${d.matched.date}` : d.status === "not-seen" ? "Not seen yet" : "Scheduled");
  const schedule = u.debits.length ? disclosure("Schedule", plural(u.debits.length, "debit"), "data-fin-upcoming-schedule",
    html`<div class="fin-table-wrap"><table class="fin-table fin-table--schedule">
        <thead><tr><th scope="col">Date</th><th scope="col">Tax</th><th scope="col" class="fin-num">Amount</th></tr></thead>
        <tbody>${u.debits.map((d) => html`<tr class="${d.status === "paid" ? "is-done" : ""}">
          <th scope="row">${e(d.date)}${d.approximate ? " ~" : ""}</th>
          <td>${e(TAX_TYPE[d.taxType] || d.taxType)} <span class="fin-muted">${e(status(d))}</span></td>
          <td class="fin-num">${formatEur(d.amount)}</td></tr>`).join("")}</tbody>
      </table></div>`) : html`<p class="fin-muted" data-fin-upcoming-none>No scheduled debits in this window.</p>`;
  return figure({
    id: "fin-upcoming-heading", size: "sm", label: "Tax debits, next 30 days", value: formatEur(u.dueNext30), attr: "data-fin-due30",
    state: u.shortfall ? html`<span class="dk-badge dk-badge--danger" data-fin-shortfall>balance short</span>` : "",
    rows: row(`Next ${e(String(u.days))} days`, formatEur(u.dueInWindow), "data-fin-due-window"),
    extra: schedule,
  });
}

/** A year with nothing in it says so once instead of drawing a page of zeros. */
export function emptyYearMarkup(summary, e) {
  return html`<div class="dk-empty" data-fin-empty>
      <p class="dk-empty__title">Nothing booked in ${e(summary.period.label)}</p>
      <div class="dk-empty__actions"><a class="dk-button dk-button--secondary dk-button--sm" href="/bookkeeping">Open Bookkeeping</a></div>
    </div>`;
}

export function overviewMarkup(summary, e, today = "9999-12-31", options = {}) {
  if (isEmptyYear(summary)) return emptyYearMarkup(summary, e);
  const finished = isFinishedYear(summary, today);
  return html`<div class="fin-row fin-row--year${summary.taxReturn ? " is-assessed" : ""}" data-fin-year-row>
      ${profitMarkup(summary)}
      ${taxesMarkup(summary, e)}
      ${vatMarkup(summary, e)}
    </div>
    ${finished ? "" : aheadMarkup()}
    <section class="fin-months" aria-labelledby="fin-months-heading">
      <h2 id="fin-months-heading" class="fin-section-title">By month</h2>
      ${chartsMarkup(summary, e, today, options)}
      ${monthTableMarkup(summary, e, today)}
    </section>`;
}

const errorMarkup = (title, message, retry) => html`<div class="dk-callout dk-callout--danger fin-error" role="alert">
      <div class="dk-callout__body"><span class="dk-callout__title">${title}</span><span>${message}</span></div>
      <div class="dk-callout__actions"><button type="button" class="dk-button dk-button--secondary dk-button--sm" ${retry}>Try again</button></div>
    </div>`;

export function createFinanceOverviewSurface(context) {
  const { documentList, escapeHtml, navigateCanonicalWorkspace, request, setRouteTitle, todayIsoDate, workApiUrl } = context;
  const locationRef = context.locationRef || globalThis.location;
  const historyRef = context.historyRef || globalThis.history;
  let generation = 0;

  async function renderFinanceOverviewSurface() {
    const today = typeof todayIsoDate === "function" ? todayIsoDate() : berlinToday();
    let period = periodFromParams(new URLSearchParams(locationRef?.search || ""), today);
    documentList.replaceChildren();
    const surface = document.createElement("section");
    surface.className = "finance-overview-surface";
    documentList.append(surface);
    setRouteTitle("Finance");
    surface.innerHTML = html`<header class="dk-page-header">
        <div class="dk-page-header__main"><h1 class="dk-page-header__title">Finance</h1>
          <p class="dk-page-header__subtitle fin-period-label" data-fin-label role="status"></p></div>
        <div class="dk-page-header__actions" data-fin-controls>${periodControlsMarkup(period, today, escapeHtml)}</div>
      </header>
      <div class="fin-body" data-fin-body></div>
      <div class="fin-tooltip" data-fin-tooltip role="status" hidden></div>`;

    const body = surface.querySelector("[data-fin-body]");
    const label = surface.querySelector("[data-fin-label]");
    const tooltip = surface.querySelector("[data-fin-tooltip]");
    const currentYear = today.slice(0, 4);

    // The upcoming-debit schedule is period-independent, so it is fetched
    // once; whether it shows is a per-year decision: it belongs to the live
    // current year only, never to a closed year.
    let upcomingHtml = "";
    let upcomingError = "";
    let upcomingStarted = false;
    let estimateClosed = false;
    let estimatePending = true;
    let shown = null;
    const isCurrent = (mine) => mine === generation && surface.isConnected;

    function syncUpcoming() {
      const box = surface.querySelector("[data-fin-upcoming]");
      if (!box) return;
      const live = period.year === currentYear && !estimateClosed;
      if (!live) box.innerHTML = "";
      else if (upcomingError) box.innerHTML = errorMarkup("Could not load upcoming tax debits", upcomingError, "data-fin-upcoming-retry");
      else if (upcomingHtml && !estimatePending) box.innerHTML = upcomingHtml;
      // An assessed year has neither an estimate nor debits: the row goes.
      const rowEl = surface.querySelector("[data-fin-ahead]");
      if (rowEl) rowEl.hidden = estimateClosed;
    }

    function loadUpcoming() {
      upcomingStarted = true;
      upcomingError = "";
      upcomingHtml = "";
      const box = surface.querySelector("[data-fin-upcoming]");
      if (box) box.innerHTML = skeleton();
      request(workApiUrl("/api/finance/upcoming?days=60"))
        .then((u) => { upcomingHtml = upcomingMarkup(u, escapeHtml); })
        .catch((error) => { upcomingError = escapeHtml(error?.message || "request failed"); })
        .finally(() => { if (surface.isConnected) syncUpcoming(); });
    }

    // The chart is drawn for the width it has, so its text keeps a readable
    // size from a phone to a wide window.
    function drawCharts() {
      if (!shown) return;
      const slots = chartSlots(shown, today);
      for (const chart of surface.querySelectorAll("[data-fin-chart]")) {
        const plot = chart.querySelector("[data-fin-chart-plot]");
        const width = Math.round(plot.clientWidth);
        if (!width || plot.dataset.width === String(width)) continue;
        plot.dataset.width = String(width);
        plot.innerHTML = cashChartMarkup(slots, escapeHtml, { width });
      }
    }
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
      if (surface.isConnected) drawCharts();
      else observer.disconnect();
    }) : null;
    observer?.observe(body);

    async function load() {
      const mine = ++generation;
      const query = new URLSearchParams(period);
      shown = null;
      tooltip.hidden = true;
      label.textContent = `Loading ${period.year}…`;
      body.setAttribute("aria-busy", "true");
      body.innerHTML = html`<div class="fin-row fin-row--loading" data-fin-loading aria-hidden="true">
        ${skeleton()}${skeleton()}${skeleton()}</div>`;
      try {
        const summary = await request(workApiUrl(`/api/finance/summary?${query}`));
        if (!isCurrent(mine)) return;
        label.textContent = statusLine(summary, today);
        shown = isEmptyYear(summary) ? null : summary;
        body.innerHTML = overviewMarkup(summary, escapeHtml, today);
        drawCharts();
        // A finished year is actuals only: no estimate is even requested.
        estimateClosed = isFinishedYear(summary, today);
        estimatePending = !estimateClosed;
        if (estimateClosed) syncUpcoming();
        else {
          loadTaxEstimate();
          if (!upcomingStarted && period.year === currentYear && surface.querySelector("[data-fin-upcoming]")) loadUpcoming();
        }
      } catch (error) {
        if (!isCurrent(mine)) return;
        shown = null;
        label.textContent = period.year;
        body.innerHTML = errorMarkup("Could not load the finance summary", escapeHtml(error?.message || "request failed"), "data-fin-retry");
      } finally {
        if (isCurrent(mine)) body.removeAttribute("aria-busy");
      }
    }

    /** The estimate renders itself when a year loads; no button. */
    async function loadTaxEstimate() {
      const mine = generation;
      const box = surface.querySelector("[data-fin-estimate-body]");
      if (!box) return;
      estimatePending = true;
      box.innerHTML = skeleton() + skeleton();
      try {
        const estimate = await request(workApiUrl(`/api/finance/tax-estimate?year=${encodeURIComponent(period.year)}`));
        if (!isCurrent(mine)) return;
        estimateClosed = Boolean(estimate.assessment?.closed);
        estimatePending = false;
        box.innerHTML = taxEstimateMarkup(estimate, escapeHtml);
        syncUpcoming();
      } catch (error) {
        if (!isCurrent(mine)) return;
        estimateClosed = false;
        estimatePending = false;
        box.innerHTML = errorMarkup("Could not calculate the tax estimate", escapeHtml(error?.message || "request failed"), "data-fin-tax-estimate");
        syncUpcoming();
      }
    }

    function choose(next) {
      period = next;
      if (navigateCanonicalWorkspace) navigateCanonicalWorkspace("/finance", next, { render: false });
      else historyRef?.pushState?.({}, "", `/finance?${new URLSearchParams(next)}`);
      for (const button of surface.querySelectorAll("[data-fin-year]")) {
        button.setAttribute("aria-pressed", String(button.dataset.finYear === next.year));
      }
      load();
    }

    surface.addEventListener("click", (event) => {
      activateFinanceMonthlyRow(event, document.getSelection?.());
      const yearButton = event.target.closest("[data-fin-year]");
      if (yearButton && yearButton.getAttribute("data-fin-year") !== period.year) choose({ year: yearButton.getAttribute("data-fin-year") });
      if (event.target.closest("[data-fin-retry]")) load();
      if (event.target.closest("[data-fin-tax-estimate]")) loadTaxEstimate();
      if (event.target.closest("[data-fin-upcoming-retry]")) loadUpcoming();
    });
    surface.addEventListener("pointerover", (event) => {
      const mark = event.target.closest?.("[data-fin-hover]");
      if (!mark) return;
      tooltip.textContent = mark.getAttribute("data-fin-hover");
      tooltip.hidden = false;
    });
    surface.addEventListener("pointermove", (event) => {
      if (tooltip.hidden) return;
      const box = surface.getBoundingClientRect();
      tooltip.style.left = `${Math.max(0, Math.min(event.clientX - box.left + 12, box.width - 240))}px`;
      tooltip.style.top = `${event.clientY - box.top + 12}px`;
    });
    surface.addEventListener("pointerout", (event) => {
      if (event.target.closest?.("[data-fin-hover]") && !event.relatedTarget?.closest?.("[data-fin-hover]")) tooltip.hidden = true;
    });

    await load();
  }

  return { renderFinanceOverviewSurface };
}
