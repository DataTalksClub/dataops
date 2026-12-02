import { escapeHtml } from "../../core/html.js";
import { html, snapshotRange } from "../plans/shared.js";
import { chartCardMarkup, hasData } from "./area-charts.js";
import { feedsTableMarkup, shortDate } from "./feeds.js";
import { headlineTilesMarkup } from "./tiles.js";
import { aiVisibilityGridMarkup, newestPeriod, watchedQueriesMarkup } from "./visibility.js";

// The Metrics page, built from GET /api/metrics/overview: headline tiles,
// one section per area, the AI-visibility grid and watched queries (from
// `tables`) in the search area, and the Feeds table. Series with no data get
// one "Waiting for feeds" line per area instead of an empty card each. No
// tabs; targets come from plan goals.

const CHART_FORMS = new Set(["line", "funnel"]);

function weekLabel(week) {
  const match = /^(\d{4})-W(\d{2})$/.exec(String(week || ""));
  if (!match) return "";
  const { from, to } = snapshotRange({ period: week });
  return `Week ${Number(match[2])} · ${shortDate(from)}–${shortDate(to)}`;
}

function headerMarkup(overview) {
  const meta = overview ? weekLabel(overview.week) : "";
  return html`<header class="dk-page-header">
    <div class="dk-page-header__main">
      <h1 class="dk-page-header__title">Metrics</h1>
      <p class="dk-page-header__subtitle">The weekly numbers. A target appears on a chart once a goal on a <a class="mkt-link" href="/plans" data-mkt-nav>plan</a> sets one.</p>
    </div>
    ${meta ? html`<p class="dk-page-header__meta mtr-week">${escapeHtml(meta)}</p>` : ""}
  </header>`;
}

// Series that share a headline group (the AI-answer share per engine) read
// as one name with a count: "AI answers naming us ×3".
function waitingNames(metrics) {
  const names = [];
  const grouped = new Map();
  for (const metric of metrics) {
    const label = metric.label || metric.metricKey;
    if (!metric.group) {
      names.push({ label, count: 1 });
    } else if (grouped.has(metric.group)) {
      grouped.get(metric.group).count += 1;
    } else {
      const entry = { label: String(label).split(" · ")[0], full: label, count: 1 };
      grouped.set(metric.group, entry);
      names.push(entry);
    }
  }
  return names.map((n) => (n.count > 1 ? `${n.label} ×${n.count}` : n.full || n.label));
}

/**
 * One quiet line for every series and table in an area that has no data
 * yet, pointing at the Feeds table where each one's fix lives.
 */
function waitingMarkup(waiting) {
  if (!waiting.length) return "";
  return html`<p class="mtr-waiting" data-mtr-waiting="${waiting.length}">
    <span class="mtr-waiting__lead">Waiting for ${waiting.length === 1 ? "a feed" : `feeds (${waiting.length})`}:</span>
    ${escapeHtml(waitingNames(waiting).join(" · "))}
    <a class="mkt-link mkt-nowrap" href="#mtr-feeds" data-mtr-jump="mtr-feeds">See Feeds ↓</a>
  </p>`;
}

function areaMarkup(area, overview) {
  const charted = (area.metrics || []).filter((m) => CHART_FORMS.has(m.form));
  const cards = charted.map((m) => chartCardMarkup(m));
  const waiting = charted.filter((m) => !hasData(m));
  if (area.key === "search") {
    const { aiVisibility, watchedQueries } = overview.tables || {};
    for (const [table, markup] of [[aiVisibility, aiVisibilityGridMarkup], [watchedQueries, watchedQueriesMarkup]]) {
      if (!table) continue;
      if (table.status === "no-data") waiting.push(table);
      else cards.push(markup(table));
    }
  }
  // An area whose only series are headline tiles (sponsor inquiries) has
  // nothing more to plot; its numbers live in the tile row and Feeds table.
  const shown = cards.filter(Boolean);
  if (!shown.length && !waiting.length) return "";
  const id = `mtr-area-${escapeHtml(area.key || "area")}`;
  return html`<section class="mkt-section mtr-area" aria-labelledby="${id}" data-mtr-area="${escapeHtml(area.key || "")}">
    <header class="dk-section-header">
      <h2 id="${id}" class="dk-section-header__title">${escapeHtml(area.label || area.key)}</h2>
    </header>
    ${shown.length ? html`<div class="mtr-cards">${shown.join("")}</div>` : ""}
    ${waitingMarkup(waiting)}
  </section>`;
}

// The two tables are feeds too: list them beside the series, with the
// newest period any cell reports as their last value.
function tableFeeds(tables = {}) {
  const ai = tables.aiVisibility;
  const queries = tables.watchedQueries;
  const rows = [];
  if (ai) {
    const period = newestPeriod((ai.rows || []).flatMap((r) => (r.cells || []).map((c) => c.period)));
    rows.push({ ...ai, metricKey: ai.metricKey, scope: "table", latest: period ? { period } : null });
  }
  if (queries) {
    const period = newestPeriod((queries.rows || []).map((r) => r.period));
    rows.push({ ...queries, metricKey: "watched-queries", scope: "table", latest: period ? { period } : null });
  }
  return rows;
}

export function overviewMarkup(overview) {
  const areas = overview?.areas || [];
  const allMetrics = areas.flatMap((a) => a.metrics || []);
  if (!allMetrics.length) {
    return html`${headerMarkup(overview)}
      <div class="dk-empty" data-mtr-state="empty">
        <p class="dk-empty__title">No series registered</p>
        <p class="dk-empty__desc">The overview lists every metric in the vocabulary.
          Add one to <code>backend/src/metrics/vocabulary.json</code>, then push values with <code>dataops metrics push</code>.</p>
      </div>`;
  }
  return html`${headerMarkup(overview)}
    ${headlineTilesMarkup(overview)}
    ${areas.map((area) => areaMarkup(area, overview)).join("")}
    <section class="mkt-section mtr-area" aria-labelledby="mtr-feeds-heading" id="mtr-feeds">
      <header class="dk-section-header">
        <h2 id="mtr-feeds-heading" class="dk-section-header__title">Feeds</h2>
      </header>
      ${feedsTableMarkup([...allMetrics, ...tableFeeds(overview.tables)])}
    </section>`;
}

/**
 * The overview endpoint is missing (404) or unreachable: say which endpoint,
 * and that the page fills in once it answers.
 */
export function overviewUnavailableMarkup(error) {
  const missing = error?.status === 404;
  const reason = missing
    ? "GET /api/metrics/overview returned 404: the overview endpoint is not deployed yet."
    : `GET /api/metrics/overview failed${error?.status ? ` (${error.status})` : ""}: ${error?.message || "the API did not answer"}.`;
  return html`${headerMarkup(null)}
    <div class="dk-empty" data-mtr-state="${missing ? "endpoint-missing" : "unavailable"}">
      <p class="dk-empty__title">${missing ? "Metrics overview not available yet" : "Could not load metrics"}</p>
      <p class="dk-empty__desc">${escapeHtml(reason)} Snapshots pushed with <code>dataops metrics push</code> are kept and appear here once it answers.</p>
      <div class="dk-empty__actions">
        <button type="button" class="dk-button dk-button--secondary dk-button--sm" data-mkt-retry>Retry</button>
      </div>
    </div>`;
}
