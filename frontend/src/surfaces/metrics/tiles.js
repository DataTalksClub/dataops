import { escapeHtml } from "../../core/html.js";
import { sparklineSvg } from "../plans/charts.js";
import { formatDelta, formatNumber, html } from "../plans/shared.js";
import { fromFirstValue } from "./area-charts.js";
import { feedNoticeMarkup, metricId, targetLineMarkup } from "./feeds.js";
import { engineOf, trendArrowMarkup } from "./visibility.js";

// The headline row: one tile per headline metric with its value, the change
// against last week, a sparkline and the plan-goal target. Headlines sharing
// a `group` (the AI-answer shares per engine) collapse into one tile.

function deltaMarkup(metric) {
  const delta = Number(metric.delta);
  if (metric.delta === null || metric.delta === undefined || !Number.isFinite(delta)) return "";
  if (delta === 0) return html`<span class="mtr-delta">no change vs last week</span>`;
  const up = delta > 0;
  const good = (metric.direction || "up") === "down" ? !up : up;
  const pct = Number(metric.deltaPct);
  const pctText = metric.unit !== "share" && Number.isFinite(pct) && pct !== 0
    ? ` (${pct > 0 ? "+" : "−"}${Math.abs(Math.round(pct))}%)`
    : "";
  const deltaText = metric.unit === "share"
    ? `${up ? "+" : "−"}${Math.round(Math.abs(delta) * 1000) / 10} pts`
    : formatDelta(delta, metric.unit);
  const tone = good ? "mtr-delta--good" : "mtr-delta--bad";
  return html`<span class="mtr-delta ${tone}"><span aria-hidden="true">${up ? "▲" : "▼"}</span> ${escapeHtml(deltaText + pctText)}`
    + html` <span class="mtr-delta__vs">vs last week</span></span>`;
}

/** Visit-to-signup conversion (0-1) the signups series carries in `details`. */
export function conversionOf(metric) {
  const rate = metric.latest?.details?.conversion;
  return rate === null || rate === undefined || !Number.isFinite(Number(rate)) ? null : Number(rate);
}

function formatRate(rate) {
  return `${(rate * 100).toFixed(1).replace(/\.0$/, "")}%`;
}

function metricTile(metric) {
  const label = escapeHtml(metric.label || metric.metricKey);
  if (metric.status === "no-data" || !metric.latest) {
    const hasChart = ["line", "bar", "funnel"].includes(metric.form);
    return html`<div class="dk-stat mtr-tile mtr-tile--empty" data-mtr-tile="${escapeHtml(metricId(metric))}">
      <span class="dk-stat__label">${label}</span>
      <span class="mtr-tile__none">No data</span>
      ${hasChart
        ? html`<span class="mtr-tile__meta">Feed missing: ${escapeHtml(metric.feed?.owner || metric.feed?.kind || "no feed")}. The fix is in the chart below.</span>`
        : feedNoticeMarkup(metric)}
    </div>`;
  }
  const conversion = conversionOf(metric);
  const target = targetLineMarkup(metric);
  const stale = metric.status === "stale"
    ? html`<span class="dk-badge dk-badge--warning" title="Last value ${escapeHtml(metric.latest.period)}">stale · ${escapeHtml(metric.latest.period)}</span>`
    : "";
  return html`<div class="dk-stat mtr-tile" data-mtr-tile="${escapeHtml(metricId(metric))}">
    <span class="dk-stat__label">${label}</span>
    <span class="mtr-tile__value">${escapeHtml(formatNumber(metric.latest.value, metric.unit))}${conversion !== null
      ? html`<span class="mtr-tile__rate"> · ${escapeHtml(formatRate(conversion))} of visits</span>`
      : ""}</span>
    <span class="mtr-tile__meta">${deltaMarkup(metric)}${stale}</span>
    <span class="mtr-tile__spark">${sparklineSvg(fromFirstValue(metric.series), { title: metric.label, target: metric.target || undefined })}</span>
    ${target ? html`<span class="mtr-tile__target">${target}</span>` : ""}
  </div>`;
}

function engineLabelFor(metric, overview) {
  const engine = engineOf(metric);
  const known = overview.tables?.aiVisibility?.engines?.find((e) => e.key === engine);
  return known?.label || String(metric.label || engine).split(" · ").at(-1);
}

function groupTile(metrics, overview) {
  const rows = metrics
    .map((metric) => html`<li class="mtr-tile__engine">
        <span>${escapeHtml(engineLabelFor(metric, overview))}</span>
        <span class="mtr-tile__engine-value">${metric.latest && metric.status !== "no-data"
          ? html`${escapeHtml(formatNumber(metric.latest.value, metric.unit))}${trendArrowMarkup(metric.delta, metric)}`
          : html`<span class="mkt-muted">–</span>`}</span>
      </li>`)
    .join("");
  const allEmpty = metrics.every((m) => m.status === "no-data" || !m.latest);
  return html`<div class="dk-stat mtr-tile" data-mtr-tile="${escapeHtml(metrics[0].group)}">
    <span class="dk-stat__label">AI answers name us</span>
    ${allEmpty
      ? html`<span class="mtr-tile__none">No data</span>
        <span class="mtr-tile__meta">Feed missing: ${escapeHtml(metrics[0].feed?.owner || "no feed")}. The fix is in the charts below.</span>`
      : html`<ul class="mtr-tile__engines">${rows}</ul>
        <span class="mtr-tile__meta">Academy panel, non-brand prompts</span>`}
  </div>`;
}

export function headlineTilesMarkup(overview) {
  const tiles = [];
  const placed = new Set();
  const headlines = (overview.areas || []).flatMap((area) => (area.metrics || []).filter((m) => m.headline));
  for (const metric of headlines) {
    if (!metric.group) {
      tiles.push(metricTile(metric));
    } else if (!placed.has(metric.group)) {
      placed.add(metric.group);
      tiles.push(groupTile(headlines.filter((m) => m.group === metric.group), overview));
    }
  }
  if (!tiles.length) return "";
  return html`<section class="mtr-tiles dk-stat-strip" aria-label="Headline numbers">${tiles.join("")}</section>`;
}
