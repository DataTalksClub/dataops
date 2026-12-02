import { escapeHtml } from "../../core/html.js";
import { formatNumber, html } from "../plans/shared.js";
import { feedNoticeMarkup } from "./feeds.js";

// Search and AI visibility tables from `overview.tables`: the AI-answer grid
// (panels by engines, share named, trend arrow against the previous run) and
// the watched Google queries (average position and clicks).

/** `panel:academy:chatgpt` → "chatgpt". */
export function engineOf(metric) {
  return String(metric.scope || "").split(":").at(-1);
}

/**
 * ▲ / ▼ against the previous run, coloured by whether that direction is good
 * for the series, with the change spelled out for screen readers.
 */
export function trendArrowMarkup(delta, { unit = "count", direction = "up" } = {}) {
  const num = Number(delta);
  if (delta === null || delta === undefined || !Number.isFinite(num)) return "";
  const epsilon = unit === "share" ? 0.005 : 0.05;
  if (Math.abs(num) < epsilon) {
    return html`<span class="mtr-trend mtr-trend--flat" aria-hidden="true">·</span><span class="dk-visually-hidden">unchanged</span>`;
  }
  const up = num > 0;
  const good = direction === "down" ? !up : up;
  const change = unit === "share" ? `${Math.round(Math.abs(num) * 100)} points` : formatNumber(Math.abs(num), unit);
  const tone = good ? "mtr-trend--good" : "mtr-trend--bad";
  return html`<span class="mtr-trend ${tone}" aria-hidden="true">${up ? "▲" : "▼"}</span>`
    + html`<span class="dk-visually-hidden">${up ? "up" : "down"} ${escapeHtml(change)}</span>`;
}

function valueCell(value, delta, options, staleTitle = "") {
  if (value === null || value === undefined) return html`<span class="mkt-muted" title="No data yet">–</span>`;
  const stale = staleTitle ? html` <span class="mtr-stale-mark" title="${escapeHtml(staleTitle)}">stale</span>` : "";
  return html`${escapeHtml(formatNumber(value, options.unit))}${trendArrowMarkup(delta, options)}${stale}`;
}

/** The newest period any cell or row reports. */
export function newestPeriod(periods) {
  return periods.filter(Boolean).sort().at(-1) || null;
}

/** Panels as rows, engines as columns, share named in each cell. */
export function aiVisibilityGridMarkup(table) {
  if (!table) return "";
  const engines = table.engines || [];
  const rows = table.rows || [];
  const newest = newestPeriod(rows.flatMap((r) => (r.cells || []).map((c) => c.period)));
  const options = { unit: table.unit || "share", direction: "up" };
  const body = rows
    .map((row) => {
      const byEngine = new Map((row.cells || []).map((c) => [c.engine, c]));
      const cells = engines
        .map((engine) => {
          const cell = byEngine.get(engine.key) || {};
          const stale = cell.period && newest && cell.period < newest ? `Last value ${cell.period}` : "";
          return html`<td class="mkt-num">${valueCell(cell.value, cell.delta, options, stale)}</td>`;
        })
        .join("");
      return html`<tr><th scope="row">${escapeHtml(row.label || row.panel)}</th>${cells}</tr>`;
    })
    .join("");

  return html`<article class="mtr-card mtr-card--wide" aria-labelledby="mtr-ai-grid-title" data-mtr-table="ai-visibility">
    <header class="mtr-card__head">
      <h3 id="mtr-ai-grid-title" class="mtr-card__title">${escapeHtml(table.label || "Named in AI answers")}</h3>
      <p class="mtr-card__sub">Share of non-brand prompts naming us${newest ? html`, run ${escapeHtml(newest)}` : ""}.
        Arrows compare with the previous run.</p>
    </header>
    ${feedNoticeMarkup(table)}
    <div class="mkt-table-wrap"><table class="dk-table mtr-grid">
      <thead><tr><th scope="col">Panel</th>${engines.map((e) => html`<th scope="col" class="mkt-num">${escapeHtml(e.label || e.key)}</th>`).join("")}</tr></thead>
      <tbody>${body}</tbody>
    </table></div>
  </article>`;
}

/** Watched Google queries: average position (lower is better) and clicks. */
export function watchedQueriesMarkup(table) {
  if (!table) return "";
  const rows = (table.rows || [])
    .map((row) => html`<tr>
        <th scope="row">${escapeHtml(row.query)}</th>
        <td class="mkt-num">${valueCell(row.position?.value, row.position?.delta, { unit: "position", direction: "down" })}</td>
        <td class="mkt-num">${valueCell(row.clicks?.value, row.clicks?.delta, { unit: "count", direction: "up" })}</td>
      </tr>`)
    .join("");
  const newest = newestPeriod((table.rows || []).map((r) => r.period));
  return html`<article class="mtr-card mtr-card--wide" aria-labelledby="mtr-queries-title" data-mtr-table="watched-queries">
    <header class="mtr-card__head">
      <h3 id="mtr-queries-title" class="mtr-card__title">${escapeHtml(table.label || "Watched Google queries")}</h3>
      <p class="mtr-card__sub">Average position (lower is better) and clicks${newest ? html`, week ${escapeHtml(newest)}` : ""}.</p>
    </header>
    ${feedNoticeMarkup(table)}
    ${rows
      ? html`<div class="mkt-table-wrap"><table class="dk-table mtr-queries">
          <thead><tr><th scope="col">Query</th><th scope="col" class="mkt-num">Position</th><th scope="col" class="mkt-num">Clicks</th></tr></thead>
          <tbody>${rows}</tbody>
        </table></div>`
      : ""}
  </article>`;
}
