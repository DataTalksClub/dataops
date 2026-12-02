import { escapeHtml } from "../../core/html.js";
import { formatApiError, mountPageFrame } from "../plans/frame.js";
import { berlinToday, formatNumber, html, normalizeSnapshotsPayload, snapshotRange } from "../plans/shared.js";

// Metrics at /metrics. The overview (headline tiles, areas, feed status) is
// still to come; until then the page lists the latest value of every series.
export function metricsMarkup(snapshots, loadError = "") {
  const latest = new Map();
  for (const snapshot of snapshots || []) {
    const key = [snapshot.metricKey, snapshot.scope, snapshot.source].join("|");
    const current = latest.get(key);
    if (!current || snapshotRange(snapshot).to > snapshotRange(current).to) latest.set(key, snapshot);
  }
  const rows = [...latest.values()]
    .sort((a, b) => String(a.metricKey).localeCompare(String(b.metricKey)) || String(a.scope).localeCompare(String(b.scope)))
    .map((s) => html`<tr>
        <td><code>${escapeHtml(s.metricKey)}</code></td>
        <td><code>${escapeHtml(s.scope)}</code></td>
        <td>${escapeHtml(s.source)}</td>
        <td class="mkt-nowrap">${escapeHtml(snapshotRange(s).to)}</td>
        <td class="mkt-num">${escapeHtml(formatNumber(s.value, s.unit))}</td>
      </tr>`)
    .join("");
  return html`<header class="dk-page-header">
      <div class="dk-page-header__main">
        <h1 class="dk-page-header__title">Metrics</h1>
      </div>
    </header>
    <p class="dk-callout" role="status">Overview coming. Targets are set as goals on a plan.</p>
    ${loadError
      ? html`<div class="dk-callout dk-callout--warning" role="status">
          ${escapeHtml(loadError)}
          <button type="button" class="dk-button dk-button--secondary dk-button--sm" data-mkt-retry>Retry</button>
        </div>`
      : ""}
    <section class="mkt-section" aria-labelledby="mkt-series-heading">
      <header class="dk-section-header">
        <h2 id="mkt-series-heading" class="dk-section-header__title">Latest snapshots</h2>
      </header>
      ${rows
        ? html`<div class="mkt-table-wrap"><table class="dk-table mkt-table">
            <thead>
              <tr>
                <th scope="col">Metric</th>
                <th scope="col">Scope</th>
                <th scope="col">Source</th>
                <th scope="col">Period end</th>
                <th scope="col" class="mkt-num">Value</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table></div>`
        : html`<p class="mkt-muted">No snapshots recorded yet.</p>`}
    </section>`;
}

export function createMetricsSurface(context) {
  const { documentList, documentRef, navigateCanonicalWorkspace, request, setRouteTitle, todayIsoDate, workApiUrl } = context;
  let generation = 0;

  async function renderMetricsSurface() {
    const doc = documentRef || globalThis.document;
    const today = typeof todayIsoDate === "function" ? todayIsoDate() : berlinToday();
    const mine = ++generation;
    const { body } = mountPageFrame({
      doc,
      documentList,
      navigateCanonicalWorkspace,
      reload: () => load(),
      onClick() {},
      async onSubmit() {},
    });

    async function load() {
      setRouteTitle("Metrics");
      try {
        const from = new Date(Date.parse(`${today}T00:00:00Z`) - 182 * 86400000).toISOString().slice(0, 10);
        const payload = await request(workApiUrl("/api/metrics", { from }));
        if (mine !== generation) return;
        body.innerHTML = metricsMarkup(normalizeSnapshotsPayload(payload));
      } catch (error) {
        if (mine !== generation) return;
        body.innerHTML = metricsMarkup([], formatApiError(error, "Could not load metrics."));
      }
    }

    await load();
  }

  return { renderMetricsSurface };
}
