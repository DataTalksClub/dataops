import { escapeHtml } from "../../core/html.js";
import { recordLayout } from "../../core/record.js";
import { goalChartMarkup } from "./charts.js";
import { berlinToday, formatNumber, goalState, html, ownerNameMarkup, shortDate, snapshotRange } from "./shared.js";

const SOURCES = {
  gsc: "Google Search Console",
  dataops: "DataOps",
  "treg-seranking": "SE Ranking",
  "treg-moz": "Moz",
  "aeo-panel": "AI answers panel",
};
const SCOPES = [
  ["prefix:", "Pages under "],
  ["page:", "Page "],
  ["queryset:", "Query set "],
  ["query:", "Query "],
  ["domain:", "Domain "],
  ["panel:", "Panel "],
  ["track:", "Track "],
  ["issue:", "Newsletter issue "],
  ["card:", "Card "],
  ["utm_content:", "Links tagged "],
  ["utm_campaign:", "Campaign tag "],
];
const WINDOWS = { week: "Each week", rolling28: "Rolling 28 days" };

/** A metric key in words, for a metric the vocabulary does not name: "gsc_nonbrand_clicks" reads "Gsc nonbrand clicks". */
const metricLabel = (key) => String(key || "").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

function scopeLabel(scope) {
  const value = String(scope || "");
  if (value === "site") return "Whole site";
  const known = SCOPES.find(([prefix]) => value.startsWith(prefix));
  return known ? `${known[1]}${value.slice(known[0].length)}` : value;
}

const weekLabel = (snapshot, today) => {
  const { from, to } = snapshotRange(snapshot);
  const start = shortDate(from, today);
  const end = shortDate(to, today);
  if (!start || !end || start === end) return end || start || "No period";
  // "7–13 Dec" within a month, "30 Nov – 6 Dec" across two.
  return from.slice(0, 7) === to.slice(0, 7) ? `${Number(from.slice(8))}–${end}` : `${start} – ${end}`;
};

function snapshotsMarkup(ordered, ownerNames, today) {
  const rows = ordered
    .map((s) => {
      const recorded = [shortDate(s.pushedAt, today), s.pushedBy ? ownerNameMarkup(s.pushedBy, ownerNames) : ""].filter(Boolean).join(" · ");
      return html`<tr>
        <td class="mkt-nowrap">${escapeHtml(weekLabel(s, today))}</td>
        <td class="mkt-num">${escapeHtml(formatNumber(s.value, s.unit))}</td>
        <td>
          ${s.provisional ? html`<span class="dk-badge dk-badge--warning">Provisional</span>` : ""}
          ${escapeHtml(s.note || "")}
          ${s.artifactId
            ? html`<a class="mkt-link" href="/api/artifacts/${encodeURIComponent(s.artifactId)}" target="_blank" rel="noopener">Open artifact</a>`
            : ""}
        </td>
        <td class="mkt-muted">${recorded}</td>
      </tr>`;
    })
    .join("");
  return html`<table class="dk-table mkt-table mkt-snapshots">
    <thead>
      <tr>
        <th scope="col">Period</th>
        <th scope="col" class="mkt-num">Value</th>
        <th scope="col">Note</th>
        <th scope="col">Recorded</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>`;
}

/**
 * One goal as a record page: the way back to its plan, its state with the
 * current value and the target, the trend, and the measurements behind it as
 * a closed row. A goal that still needs its baseline and target says so as
 * the next step.
 */
export function goalDetailMarkup(plan, goal, snapshots = [], ownerNames = new Map(), today = berlinToday(), isOpen = () => false) {
  const planId = plan?.id || goal?.planId || "";
  const ordered = (snapshots || [])
    .map((s) => ({ ...s, periodEnd: snapshotRange(s).to }))
    .sort((a, b) => String(b.periodEnd || "").localeCompare(String(a.periodEnd || "")));
  const unit = goal?.unit || ordered[0]?.unit || "";
  const measured = goal?.value !== null && goal?.value !== undefined;
  const number = (value) => formatNumber(value, unit);
  // The value the straight line from baseline to target passes through today.
  const onLine = Number(goal?.expected);
  const expected = goal?.expected === null || goal?.expected === undefined || !Number.isFinite(onLine)
    ? ""
    : number(unit === "share" ? onLine : Math.abs(onLine) >= 100 ? Math.round(onLine) : Math.round(onLine * 10) / 10);

  const headHtml = recordLayout.headMarkup({
    back: { label: plan?.title || "Plan", href: planId ? `/plans/${encodeURIComponent(planId)}` : "/plans", attributes: "data-mkt-nav" },
    context: "Goal",
    title: goal?.title || "Untitled goal",
    status: goalState(goal?.status),
    facts: [
      measured ? `${number(goal.value)} now` : "",
      goal?.target ? `Target ${number(goal.target.value)} by ${shortDate(goal.target.date, today)}` : "No target yet",
    ],
    secondary: [{ label: "Open Metrics", href: "/metrics", attributes: "data-mkt-nav" }],
  });

  const facts = recordLayout.factsMarkup([
    ["Metric", goal?.metricLabel || metricLabel(goal?.metricKey)],
    ["Measured on", scopeLabel(goal?.scope)],
    ["Source", SOURCES[goal?.source] || goal?.source],
    ["Counted", WINDOWS[goal?.window]],
    ["Baseline", goal?.baseline
      ? `${number(goal.baseline.value)} on ${shortDate(goal.baseline.date, today)}${goal.baseline.note ? `: ${goal.baseline.note}` : ""}`
      : ""],
    ["Expected by now", expected],
  ]);

  return recordLayout.markup({
    className: "mkt-record",
    headHtml,
    nextHtml: goal?.calibrationRequired
      ? recordLayout.nextMarkup({
          text: "Set the baseline and the target",
          meta: measured ? "The metric has data, but nothing to compare it against yet." : "Do this once the metric has data.",
        })
      : "",
    asideHtml: recordLayout.sectionMarkup({ title: "Details", bodyHtml: facts }),
    mainHtml: html`${recordLayout.sectionMarkup({ title: "Trend", bodyHtml: goalChartMarkup(snapshots, goal) })}
      ${ordered.length
        ? html`<div class="dk-disclosures">${recordLayout.disclosureMarkup({
            title: "Measurements",
            meta: `${ordered.length} recorded · latest ${weekLabel(ordered[0], today)}`,
            open: isOpen("measurements"),
            attributes: 'data-mkt-disclosure="measurements"',
            bodyHtml: snapshotsMarkup(ordered, ownerNames, today),
          })}</div>`
        : ""}`,
  });
}
