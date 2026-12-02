import { escapeHtml } from "../../core/html.js";
import { goalChartMarkup } from "./charts.js";
import { formatNumber, html, statusBadge, snapshotRange } from "./shared.js";

export function goalDetailMarkup(plan, goal, snapshots = []) {
  const planId = plan?.id || goal?.planId || "";
  const planTitle = plan?.title || planId;
  const rows = (snapshots || []).map((s) => ({ ...s, periodStart: snapshotRange(s).from, periodEnd: snapshotRange(s).to }))
    .sort((a, b) => String(b.periodEnd || "").localeCompare(String(a.periodEnd || "")))
    .map((s) => {
      const period = s.periodStart && s.periodStart !== s.periodEnd
        ? `${s.periodStart} – ${s.periodEnd}`
        : s.periodEnd || "–";
      const artifact = s.artifactId
        ? html`<a class="mkt-link" href="/api/artifacts/${encodeURIComponent(s.artifactId)}" target="_blank" rel="noopener">${escapeHtml(s.artifactId)}</a>`
        : "–";
      return html`<tr>
        <td class="mkt-nowrap">${escapeHtml(period)}</td>
        <td class="mkt-num">${escapeHtml(formatNumber(s.value, s.unit))}</td>
        <td>${escapeHtml(s.source || goal?.source || "–")}</td>
        <td>${escapeHtml(s.note || "–")}</td>
        <td>${s.provisional ? html`<span class="dk-badge dk-badge--warning">provisional</span>` : "final"}</td>
        <td>${artifact}</td>
        <td class="mkt-muted mkt-nowrap">${escapeHtml(s.pushedBy || "")} ${escapeHtml(String(s.pushedAt || "").slice(0, 10))}</td>
      </tr>`;
    })
    .join("");

  return html`<header class="dk-page-header">
      <div class="dk-page-header__main">
        <p class="mkt-trail">
          <a href="/plans" data-mkt-nav>Plans</a> /
          ${planId ? html`<a href="/plans/${encodeURIComponent(planId)}" data-mkt-nav>${escapeHtml(planTitle)}</a> /` : ""}
        </p>
        <h1 class="dk-page-header__title">${escapeHtml(goal?.title || goal?.ref || "Goal")} ${statusBadge(goal?.status || "no-data", "goal")}</h1>
        <p class="mkt-meta">
          <span>Metric: <code>${escapeHtml(goal?.metricKey || "–")}</code></span>
          <span>Scope: <code>${escapeHtml(goal?.scope || "–")}</code></span>
          <span>Source: <code>${escapeHtml(goal?.source || "–")}</code></span>
          ${goal?.window ? html`<span>Window: ${escapeHtml(goal.window)}</span>` : ""}
        </p>
        <p class="mkt-meta">
          ${goal?.baseline
            ? html`<span>Baseline: <strong>${escapeHtml(formatNumber(goal.baseline.value))}</strong>
                (${escapeHtml(goal.baseline.date || "")}${goal.baseline.note ? `, ${escapeHtml(goal.baseline.note)}` : ""})</span>`
            : ""}
          ${goal?.target ? html`<span>Target: <strong>${escapeHtml(formatNumber(goal.target.value))}</strong> by ${escapeHtml(goal.target.date || "")}</span>` : ""}
        </p>
      </div>
    </header>

    ${goal?.calibrationRequired ? html`<p class="dk-callout" role="status">Baseline and target need calibration after measurement.</p>` : ""}
    <section class="mkt-section" aria-labelledby="mkt-goal-chart-heading">
      <h2 id="mkt-goal-chart-heading" class="dk-section-header__title">Series</h2>
      ${goalChartMarkup(snapshots, goal)}
    </section>

    <section class="mkt-section" aria-labelledby="mkt-snapshots-heading">
      <header class="dk-section-header">
        <h2 id="mkt-snapshots-heading" class="dk-section-header__title">Snapshots</h2>
      </header>
      ${rows
        ? html`<div class="mkt-table-wrap"><table class="dk-table mkt-table">
            <thead>
              <tr>
                <th scope="col">Period</th>
                <th scope="col" class="mkt-num">Value</th>
                <th scope="col">Source</th>
                <th scope="col">Note</th>
                <th scope="col">State</th>
                <th scope="col">Artifact</th>
                <th scope="col">Pushed</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table></div>`
        : html`<p class="mkt-muted">No snapshots yet.</p>`}
    </section>`;
}

