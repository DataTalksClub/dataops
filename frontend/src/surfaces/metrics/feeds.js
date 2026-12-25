import { escapeHtml } from "../../core/html.js";
import { formatNumber, html, snapshotRange } from "../plans/shared.js";

// Feed state for the Metrics page: the notice that names a feed and its fix
// (beside a stale chart, and under a missing or stale row of the Feeds
// table), the plan-goal target line, and the Feeds table itself.

export function metricId(metric) {
  return [metric.metricKey, metric.scope, metric.source].join("|");
}

export function periodEnd(point) {
  return point?.periodEnd || (point?.period ? snapshotRange(point).to : "");
}

const PUSH_HINT = "Push by hand: ";

// The first sentence leads in bold ("No data yet.", "Last value 2026-W45,
// 3 weeks old."); a "Push by hand:" command renders as code.
function reasonMarkup(reason, feed) {
  let text = String(reason || "");
  let command = "";
  const at = text.indexOf(PUSH_HINT);
  if (at !== -1) {
    command = text.slice(at + PUSH_HINT.length).trim();
    text = text.slice(0, at).trim();
  } else if (feed.kind === "push" && feed.command) {
    command = feed.command;
  }
  const lead = /^.*?\.(?=\s|$)/.exec(text)?.[0] || text;
  const rest = text.slice(lead.length).trim();
  return html`<strong>${escapeHtml(lead)}</strong>${rest ? ` ${escapeHtml(rest)}` : ""}${command
    ? html` ${PUSH_HINT.trim()} <code class="mtr-command">${escapeHtml(command)}</code>`
    : ""}`;
}

/**
 * The notice a chart or table shows when its feed has no data, or beside the
 * chart when the last value is stale. The API writes the sentence (feed,
 * owner, cadence and fix, per metrics-design.md §3); this lays it out.
 */
export function feedNoticeMarkup(item) {
  if (item.status !== "no-data" && item.status !== "stale") return "";
  const feed = item.feed || {};
  const fallback = item.status === "stale" ? `Last value ${item.latest?.period || "unknown"}.` : "No data yet.";
  return html`<p class="mtr-notice${item.status === "stale" ? " mtr-notice--stale" : ""}" data-mtr-state="${item.status}">${reasonMarkup(
    item.statusReason || fallback,
    feed,
  )}</p>`;
}

/**
 * "target 1,500 · Academy discovery →" linking to the plan goal that set it.
 * A series no active plan goal covers shows nothing: the page subtitle says
 * once where targets come from.
 */
export function targetLineMarkup(metric) {
  const target = metric.target;
  if (!target || !Number.isFinite(Number(target.value))) return "";
  const href = target.goalRef
    ? `/plans/${encodeURIComponent(target.planId)}/goals/${encodeURIComponent(target.goalRef)}`
    : `/plans/${encodeURIComponent(target.planId)}`;
  const planTitle = target.planTitle || target.planId;
  const by = target.date ? ` by ${shortDate(target.date)}` : "";
  const text = `target ${formatNumber(target.value, metric.unit)}${by} · ${planTitle} →`;
  return html`<a class="mtr-target" href="${href}" data-mkt-nav>${escapeHtml(text)}</a>`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function shortDate(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
  if (!match) return String(iso || "");
  return `${Number(match[3])} ${MONTHS[Number(match[2]) - 1]}`;
}

const STATUS_BADGE = {
  stale: ["dk-badge--warning", "Stale"],
  "no-data": ["", "Missing"],
};

// A feed that works is a word; the badge marks the ones that need attention.
function feedStatusBadge(metric) {
  if (metric.status === "ok") return html`<span class="mkt-muted">OK</span>`;
  const [tone, label] = STATUS_BADGE[metric.status] || ["", metric.status || "unknown"];
  return html`<span class="dk-badge ${tone}">${escapeHtml(label)}</span>`;
}

// Feeds that need attention come first: missing, then stale, then ok.
const STATUS_ORDER = { "no-data": 0, stale: 1 };

/**
 * One row per series: who feeds it, when it last arrived, and its state.
 * Missing and stale feeds lead, each with its fix (the API's sentence and the
 * push command) folded under the row; an ok feed is a single line.
 */
export function feedsTableMarkup(metrics) {
  if (!metrics.length) {
    return html`<p class="mkt-muted">No series are registered yet.</p>`;
  }
  const rank = (metric) => STATUS_ORDER[metric.status] ?? 2;
  const rows = metrics
    .map((metric, index) => ({ metric, index }))
    .sort((a, b) => rank(a.metric) - rank(b.metric) || a.index - b.index)
    .map(({ metric }) => {
      const feed = metric.feed || {};
      const latest = metric.latest;
      const fix = feedNoticeMarkup(metric);
      return html`<tr data-mtr-feed="${escapeHtml(metricId(metric))}" data-mtr-feed-status="${escapeHtml(metric.status || "")}"${fix ? ' class="mtr-feeds__row--has-fix"' : ""}>
        <td class="mtr-feeds__metric">${escapeHtml(metric.label || metric.metricKey)}</td>
        <td data-label="Fed by">${escapeHtml(feed.owner || feed.kind || "–")}${feed.cadence ? html` <span class="mkt-muted">· ${escapeHtml(feed.cadence)}</span>` : ""}</td>
        <td data-label="Last value" class="mkt-nowrap">${latest
          ? html`${escapeHtml(latest.period)}${latest.value === undefined
            ? ""
            : html` <span class="mkt-muted">· ${escapeHtml(formatNumber(latest.value, metric.unit))}</span>`}`
          : "never"}</td>
        <td data-label="Status">${feedStatusBadge(metric)}</td>
      </tr>${fix
        ? html`<tr class="mtr-feeds__fix"><td colspan="4"><details>
            <summary>${metric.status === "stale" ? "Why it is stale" : "How to fill it"}</summary>
            ${fix}
          </details></td></tr>`
        : ""}`;
    })
    .join("");
  return html`<div class="mkt-table-wrap"><table class="dk-table mtr-feeds">
    <thead>
      <tr>
        <th scope="col">Metric</th>
        <th scope="col">Fed by</th>
        <th scope="col">Last value</th>
        <th scope="col">Status</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}
