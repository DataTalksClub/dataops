// Finance overview charts: cash per month and profit per month. Each chart is
// drawn for the width it is given, so axis text stays at its real size on a
// phone and on a wide window alike, and always lays out every month of the
// year: a year that has only started shows its bars at the left of a full
// year, not two bars stretched across the plot.
import { html } from "./shared.js";

const formatEur = (value, { sign = false } = {}) => {
  const rounded = Math.round(Number(value) * 100) / 100 || 0;
  const text = Math.abs(rounded).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (rounded < 0) return `−${text}`;
  return sign && rounded > 0 ? `+${text}` : text;
};

const shortMonth = (month) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleString("en-US", { month: "short", timeZone: "UTC" });

export const DEFAULT_CHART_WIDTH = 548;
const HEIGHT = 220;
const MARGIN = { left: 52, right: 8, top: 12, bottom: 24 };

/** Every month of the period as a slot; only months that have happened carry a mark. */
export function chartSlots(summary, today) {
  const current = today.slice(0, 7);
  return summary.months.map((m) => ({ ...m, shown: !m.future && m.month <= current, inProgress: m.month === current }));
}

// Bar path with a 4px rounded data end and a flat end on the baseline.
function bar(x, width, base, end) {
  if (Math.abs(end - base) < 0.5) return "";
  const r = Math.min(4, width / 2, Math.abs(end - base));
  const tip = end < base ? end + r : end - r;
  return `M${x},${base}V${tip}Q${x},${end} ${x + r},${end}H${x + width - r}Q${x + width},${end} ${x + width},${tip}V${base}Z`;
}

function niceMax(value) {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= value) return step * power;
  return 10 * power;
}

const compact = (value) =>
  Math.abs(value) >= 1000 ? `${Math.round(value / 100) / 10}k` : String(Math.round(value * 10) / 10);

// The axis runs from `low` to `high` in equal steps; zero is always a gridline.
function frame(slots, width, low, high, step) {
  const W = Math.max(280, Math.min(720, Math.round(width) || DEFAULT_CHART_WIDTH));
  const plotW = W - MARGIN.left - MARGIN.right;
  const plotH = HEIGHT - MARGIN.top - MARGIN.bottom;
  const y = (v) => MARGIN.top + ((high - v) / (high - low)) * plotH;
  const slot = plotW / slots.length;
  const ticks = [];
  for (let v = high; v >= low - step / 2; v -= step) ticks.push(Math.abs(v) < step / 1e6 ? 0 : v);
  const grid = ticks.map((v) => html`<line class="fin-chart__grid${v === 0 ? " fin-chart__base" : ""}" x1="${MARGIN.left}" x2="${W - MARGIN.right}" y1="${y(v)}" y2="${y(v)}"/>
      <text class="fin-chart__tick" x="${MARGIN.left - 8}" y="${y(v) + 4}" text-anchor="end">${v < 0 ? "−" : ""}${compact(Math.abs(v))}</text>`).join("");
  const name = (month) => (slot >= 32 ? shortMonth(month) : shortMonth(month).slice(0, 1));
  const tick = (m, cx) => html`<text class="fin-chart__tick${m.shown === false ? " is-future" : ""}" x="${cx}" y="${HEIGHT - 6}" text-anchor="middle">${name(m.month)}</text>`;
  return { W, plotH, y, slot, grid, tick, barW: Math.max(6, Math.min(28, slot * 0.5)) };
}

const svg = (f, label, marks) =>
  html`<svg viewBox="0 0 ${f.W} ${HEIGHT}" width="${f.W}" height="${HEIGHT}" role="img" aria-label="${label}">${f.grid}${marks}</svg>`;

function monthGroup(m, i, f, label, marks, e) {
  const cx = MARGIN.left + f.slot * i + f.slot / 2;
  if (m.shown === false) return f.tick(m, cx);
  return html`<g class="fin-chart__month${m.inProgress ? " is-in-progress" : ""}" data-fin-hover="${e(label)}">
        <rect class="fin-chart__hit" x="${MARGIN.left + f.slot * i}" y="${MARGIN.top}" width="${f.slot}" height="${f.plotH}"><title>${e(label)}</title></rect>
        ${marks(cx, cx - f.barW / 2)}
        ${f.tick(m, cx)}
      </g>`;
}

/**
 * Cash per month on one EUR axis: money in rises above the baseline, money
 * out hangs below it, and a dot marks the month's net cash. Position carries
 * direction, so the two fills need no status colours.
 */
export function cashChartMarkup(slots, e, { width } = {}) {
  const shown = slots.filter((m) => m.shown !== false);
  if (!shown.length) return "";
  const bound = niceMax(Math.max(...shown.map((m) => Math.max(m.moneyIn, m.moneyOut)), 1));
  const f = frame(slots, width, -bound, bound, bound / 2);
  const marks = slots.map((m, i) => monthGroup(m, i, f,
    `${m.month}: money in ${formatEur(m.moneyIn)}, money out ${formatEur(m.moneyOut)}, net cash ${formatEur(m.net, { sign: true })} EUR`,
    (cx, x) => html`<path class="fin-chart__in" d="${bar(x, f.barW, f.y(0) - 1, f.y(m.moneyIn))}"/>
        <path class="fin-chart__out" d="${bar(x, f.barW, f.y(0) + 1, f.y(-m.moneyOut))}"/>
        ${m.moneyIn || m.moneyOut ? html`<circle class="fin-chart__net" cx="${cx}" cy="${f.y(m.net)}" r="4.5"/>` : ""}`, e)).join("");
  return svg(f, "Money in, money out and net cash per month; the table below has the same numbers", marks);
}

/**
 * Profit per month excluding VAT, one bar per month: profit rises above the
 * baseline, a loss hangs below it, on an axis that follows the data range. Exact figures stay in the month table and
 * the hover text.
 */
export function profitChartMarkup(slots, e, { width } = {}) {
  const shown = slots.filter((m) => m.shown !== false);
  if (!shown.length) return "";
  const values = shown.map((m) => Number(m.netProfitExVat) || 0);
  // The axis covers the data only: a year without a loss does not reserve half the plot for one.
  const step = niceMax(Math.max(...values.map((v) => Math.abs(v)), 1)) / 2;
  const high = Math.ceil(Math.max(...values, 0) / step) * step;
  const low = -Math.ceil(Math.max(...values.map((v) => -v), 0) / step) * step;
  const f = frame(slots, width, low, high || step, step);
  const marks = slots.map((m, i) => {
    const value = Number(m.netProfitExVat) || 0;
    return monthGroup(m, i, f, `${m.month}: profit ${formatEur(value, { sign: true })} EUR, excluding VAT`, (cx, x) => {
      const d = value >= 0 ? bar(x, f.barW, f.y(0) - 1, f.y(value)) : bar(x, f.barW, f.y(0) + 1, f.y(value));
      return d ? html`<path class="fin-chart__${value >= 0 ? "profit" : "loss"}" d="${d}"/>` : "";
    }, e);
  }).join("");
  return svg(f, "Profit per month excluding VAT; the table below has the same numbers", marks);
}
