import { escapeHtml } from "../../core/html.js";
import { formatNumber, html } from "../plans/shared.js";
import { feedNoticeMarkup, metricId, periodEnd, targetLineMarkup } from "./feeds.js";

// Chart cards for an area section: a weekly line with its target line, bars
// per period (newsletter issues), and the visits → signups funnel. One series
// per chart, in the accent; the target is the one dashed line.

function withUnit(metric) {
  return (metric.series || []).map((point) => ({ ...point, unit: metric.unit }));
}

// A series that only started recently arrives padded with zero weeks. The
// plot starts at the first week with a value, but never shows fewer than
// MIN_SPAN periods, so a young series still reads as a trend.
const MIN_SPAN = 8;

export function fromFirstValue(series = []) {
  const first = series.findIndex((point) => Number(point.value) !== 0);
  if (first <= 0) return series;
  return series.slice(Math.max(0, Math.min(first, series.length - MIN_SPAN)));
}

function cardHead(metric) {
  const target = targetLineMarkup(metric);
  return html`<header class="mtr-card__head">
    <h3 class="mtr-card__title">${escapeHtml(metric.label || metric.metricKey)}</h3>
    ${target ? html`<p class="mtr-card__sub">${target}</p>` : ""}
  </header>`;
}

function niceCeil(value) {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= value) return step * power;
  return 10 * power;
}

function tickLabel(value, unit) {
  if (unit === "share") return `${Number((value * 100).toFixed(1))}%`;
  if (Math.abs(value) >= 10000) return `${Math.round(value / 1000)}K`;
  return Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function shortPeriod(point) {
  if (point.label) return String(point.label);
  return String(periodEnd(point)).slice(5, 10);
}

// Each chart renders twice: a full view and a compact one with the last 13
// weeks that CSS swaps in on a phone, so text keeps its size instead of
// shrinking with a scaled-down viewBox. A wide card gets a wider viewBox.
const SIZES = { half: 520, wide: 1040, compact: 340 };
const COMPACT_POINTS = 13;

function plotFrame(metric, size) {
  const all = fromFirstValue(withUnit(metric).filter((p) => Number.isFinite(Number(p.value))));
  const points = size === "compact" ? all.slice(-COMPACT_POINTS) : all;
  const W = SIZES[size];
  const H = size === "compact" ? 180 : 200;
  const box = { left: 44, right: 16, top: 20, bottom: 28 };
  const plotW = W - box.left - box.right;
  const plotH = H - box.top - box.bottom;
  const targetVal = metric.target ? Number(metric.target.value) : NaN;
  const values = all.map((p) => Number(p.value));
  const max = niceCeil(Math.max(...values, Number.isFinite(targetVal) ? targetVal : 0, metric.unit === "share" ? 0.01 : 1) * 1.08);
  const yFor = (v) => box.top + plotH - (v / max) * plotH;
  const grid = [max, max / 2, 0]
    .map((v) => html`<line class="mkt-chart__grid${v === 0 ? " mkt-chart__base" : ""}"
        x1="${box.left}" x2="${W - box.right}" y1="${yFor(v).toFixed(1)}" y2="${yFor(v).toFixed(1)}"/>
      <text class="mkt-chart__tick" x="${box.left - 6}" y="${(yFor(v) + 4).toFixed(1)}" text-anchor="end">${escapeHtml(tickLabel(v, metric.unit))}</text>`)
    .join("");
  const target = Number.isFinite(targetVal)
    ? html`<line class="mkt-chart__target" x1="${box.left}" x2="${W - box.right}" y1="${yFor(targetVal).toFixed(1)}" y2="${yFor(targetVal).toFixed(1)}"/>`
    : "";
  // Period labels: about one per 90 units of width, always the last one, and
  // none crowding the last.
  const every = Math.max(1, Math.ceil(points.length / Math.floor(plotW / 90)));
  const showTick = (i) => i === points.length - 1 || (i % every === 0 && points.length - 1 - i >= every * 0.75);
  return { points, W, H, box, plotW, plotH, yFor, grid, target, targetVal, showTick, size };
}

function legendMarkup(metric, frame, seriesKey) {
  if (!Number.isFinite(frame.targetVal)) return "";
  return html`<figcaption class="mkt-chart__caption">
    <span class="mkt-legend">${seriesKey}</span>
    <span class="mkt-legend"><span class="mkt-legend__line mkt-legend__line--target"></span>Target ${escapeHtml(formatNumber(frame.targetVal, metric.unit))}</span>
  </figcaption>`;
}

// The end value sits above its dot, or below it when that would land on the
// target line.
function valueLabelY(frame, cy) {
  const above = cy - 10;
  if (!Number.isFinite(frame.targetVal)) return above;
  const ty = frame.yFor(frame.targetVal);
  return Math.abs(above - 4 - ty) < 10 ? cy + 18 : above;
}

function ariaLabel(metric, points) {
  return `${metric.label || metric.metricKey}: ${points.length} periods, latest ${formatNumber(points.at(-1)?.value, metric.unit)}`;
}

function svgOpen(metric, frame) {
  const variant = frame.size === "compact" ? "compact" : "full";
  return html`<svg class="mtr-svg mtr-svg--${variant}" viewBox="0 0 ${frame.W} ${frame.H}" role="img"
    aria-label="${escapeHtml(ariaLabel(metric, frame.points))}">`;
}

/** Weekly line: 2px, a 10% wash under it, an end dot and the latest value. */
export function lineChartMarkup(metric, { wide = false } = {}) {
  const frame = plotFrame(metric, wide ? "wide" : "half");
  return html`<figure class="mkt-chart mtr-chart">
    ${legendMarkup(metric, frame, html`<span class="mtr-legend__line"></span>Weekly`)}
    ${lineSvg(metric, frame)}${lineSvg(metric, plotFrame(metric, "compact"))}
  </figure>`;
}

function lineSvg(metric, frame) {
  const { points, W, H, box, plotW, plotH, yFor } = frame;
  const xFor = (i) => (points.length === 1 ? box.left + plotW / 2 : box.left + (i / (points.length - 1)) * plotW);
  const coords = points.map((p, i) => [xFor(i), yFor(Number(p.value))]);
  const line = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const base = box.top + plotH;
  const area = coords.length > 1
    ? `M${coords[0][0].toFixed(1)},${base}L${line.replace(/ /g, "L")}L${coords.at(-1)[0].toFixed(1)},${base}Z`
    : "";
  const slot = plotW / Math.max(points.length - 1, 1);
  const marks = points
    .map((p, i) => {
      const [cx, cy] = coords[i];
      const label = `${p.period}: ${formatNumber(p.value, metric.unit)}`;
      const isLast = i === points.length - 1;
      return html`<g class="mkt-chart__point-group" data-mkt-hover="${escapeHtml(label)}">
        <rect class="mkt-chart__hit" x="${Math.max(box.left, cx - slot / 2).toFixed(1)}" y="${box.top}"
          width="${Math.min(slot, plotW).toFixed(1)}" height="${plotH}"><title>${escapeHtml(label)}</title></rect>
        ${isLast ? html`<circle class="mtr-line__end" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4"/>
          <text class="mtr-chart__value" x="${(cx - 8).toFixed(1)}" y="${valueLabelY(frame, cy).toFixed(1)}"
            text-anchor="end">${escapeHtml(formatNumber(p.value, metric.unit))}</text>` : ""}
        ${frame.showTick(i) ? html`<text class="mkt-chart__tick" x="${cx.toFixed(1)}" y="${H - 8}"
          text-anchor="${isLast ? "end" : i === 0 ? "start" : "middle"}">${escapeHtml(shortPeriod(p))}</text>` : ""}
      </g>`;
    })
    .join("");
  return html`${svgOpen(metric, frame)}
      ${frame.grid}
      ${area ? html`<path class="mtr-line__area" d="${area}"/>` : ""}
      ${frame.target}
      ${points.length > 1 ? html`<polyline class="mtr-line" points="${line}"/>` : ""}
      ${marks}
    </svg>`;
}

// A column with rounded top corners, square at the baseline.
function columnPath(x, y, w, h, r) {
  const f = (n) => n.toFixed(1);
  return `M${f(x)},${f(y + h)}V${f(y + r)}Q${f(x)},${f(y)} ${f(x + r)},${f(y)}`
    + `H${f(x + w - r)}Q${f(x + w)},${f(y)} ${f(x + w)},${f(y + r)}V${f(y + h)}Z`;
}

/** Columns, 4px rounded caps square at the baseline, value on the last cap. */
export function barChartMarkup(metric, { wide = true } = {}) {
  const frame = plotFrame(metric, wide ? "wide" : "half");
  return html`<figure class="mkt-chart mtr-chart">
    ${legendMarkup(metric, frame, html`<span class="mtr-legend__bar"></span>Per period`)}
    ${barSvg(metric, frame)}${barSvg(metric, plotFrame(metric, "compact"))}
  </figure>`;
}

function barSvg(metric, frame) {
  const { points, W, H, box, plotW, plotH, yFor } = frame;
  const slot = plotW / Math.max(points.length, 1);
  const barW = Math.min(24, Math.max(4, slot - 4));
  const bars = points
    .map((p, i) => {
      const value = Number(p.value);
      const cx = box.left + slot * i + slot / 2;
      const x = cx - barW / 2;
      const y = yFor(value);
      const h = Math.max(0, box.top + plotH - y);
      const r = Math.min(4, h, barW / 2);
      const path = h > 0 ? columnPath(x, y, barW, h, r) : "";
      const label = `${p.period}: ${formatNumber(value, metric.unit)}`;
      const isLast = i === points.length - 1;
      return html`<g class="mkt-chart__point-group" data-mkt-hover="${escapeHtml(label)}">
        <rect class="mkt-chart__hit" x="${(cx - slot / 2).toFixed(1)}" y="${box.top}" width="${slot.toFixed(1)}"
          height="${plotH}"><title>${escapeHtml(label)}</title></rect>
        ${path ? html`<path class="mtr-bar${isLast ? " mtr-bar--current" : ""}" d="${path}"/>` : ""}
        ${isLast ? html`<text class="mtr-chart__value" x="${cx.toFixed(1)}" y="${(y - 6).toFixed(1)}"
          text-anchor="middle">${escapeHtml(formatNumber(value, metric.unit))}</text>` : ""}
        ${frame.showTick(i)
          ? html`<text class="mkt-chart__tick" x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle">${escapeHtml(shortPeriod(p))}</text>`
          : ""}
      </g>`;
    })
    .join("");
  return html`${svgOpen(metric, frame)}
      ${frame.grid}${bars}${frame.target}
    </svg>`;
}

function percent(rate) {
  return `${(rate * 100).toFixed(1).replace(/\.0$/, "")}%`;
}

/**
 * Visits → signups → confirmed for the latest week, from the funnel the
 * signups series carries in `details` ({ visits, confirmed, conversion }).
 */
export function funnelMarkup(metric) {
  const details = metric.latest?.details;
  const visits = Number(details?.visits);
  if (!details || !(visits > 0)) return "";
  const signups = Number(metric.latest.value);
  const confirmed = Number(details.confirmed);
  const stages = [
    { label: "Visits", value: visits, share: 1, note: "" },
    { label: "Signups", value: signups, share: signups / visits, note: percent(signups / visits) },
  ];
  if (Number.isFinite(confirmed)) {
    stages.push({
      label: "Confirmed",
      value: confirmed,
      share: confirmed / visits,
      note: signups > 0 ? `${percent(confirmed / signups)} of signups` : "",
    });
  }
  const rows = stages
    .map((s) => html`<li class="mtr-funnel__row" data-mkt-hover="${escapeHtml(`${s.label}: ${formatNumber(s.value)}`)}">
        <span class="mtr-funnel__label">${escapeHtml(s.label)}</span>
        <span class="mtr-funnel__track"><span class="mtr-funnel__bar" style="width: ${Math.max(0.5, s.share * 100).toFixed(1)}%"></span></span>
        <span class="mtr-funnel__value">${escapeHtml(formatNumber(s.value))}${s.note
          ? html` <span class="mkt-muted">${escapeHtml(s.note)}</span>`
          : ""}</span>
      </li>`)
    .join("");
  const summary = `Week ${metric.latest.period}: ${stages.map((s) => `${formatNumber(s.value)} ${s.label.toLowerCase()}`).join(", ")}`;
  return html`<ol class="mtr-funnel" aria-label="${escapeHtml(summary)}">${rows}</ol>
    <p class="mtr-card__foot">Latest week, ${escapeHtml(metric.latest.period)}.</p>`;
}

// Series counted per newsletter issue read as bars; the API's forms are
// tile, line and funnel, so the per-issue presentation is chosen here.
const PER_ISSUE_SERIES = new Set(["newsletter_clicks"]);

export function chartForm(metric) {
  if (metric.form === "line" && PER_ISSUE_SERIES.has(metric.metricKey)) return "bar";
  return metric.form;
}

/** Whether a series has anything to plot. */
export function hasData(metric) {
  return metric.status !== "no-data" && (metric.series || []).length > 0;
}

/**
 * One chart card for a metric. A series with nothing to plot gets no card:
 * the area lists it once under "Waiting for feeds" and the Feeds table
 * carries the fix.
 */
export function chartCardMarkup(metric) {
  if (!hasData(metric)) return "";
  const form = chartForm(metric);
  let body = "";
  if (form === "bar") body = barChartMarkup(metric);
  else if (form === "funnel") {
    body = funnelMarkup(metric)
      || html`<p class="mtr-notice">No landing visits recorded for ${escapeHtml(metric.latest?.period || "this week")}, so there is no funnel.</p>`;
  } else {
    body = lineChartMarkup(metric);
  }
  const title = form === "funnel" ? `${metric.label || metric.metricKey}: visits → signups` : null;
  const wide = form === "bar" ? " mtr-card--wide" : "";
  return html`<article class="mtr-card${wide}" data-mtr-chart="${escapeHtml(metricId(metric))}" data-mtr-form="${escapeHtml(form || "line")}">
    ${title
      ? html`<header class="mtr-card__head"><h3 class="mtr-card__title">${escapeHtml(title)}</h3></header>`
      : cardHead(metric)}
    ${feedNoticeMarkup(metric)}
    ${body}
  </article>`;
}
